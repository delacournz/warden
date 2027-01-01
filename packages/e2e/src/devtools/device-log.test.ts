import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exec, ExecResult } from "@delacour/warden-core/exec";
import { createDeviceLogService, DEVICE_LOG_MAX_BYTES, writeDeviceLog } from "./device-log";
import type { NativeLogDeps } from "./native-log";

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "" });
const NOW = 1_000_000;
const MINE = '"coalitionName":"com.apple.CoreSimulator.SimDevice.U-1"';
const request = { device: "U-1", app: "dev.example.app", lastMs: 12_400 };

type Report = { mtimeMs: number; text: string };

function iosDeps(opts: { log?: string; reports?: Record<string, Report> } = {}) {
	const calls: string[] = [];
	const exec: Exec = async (cmd) => {
		const line = cmd.join(" ");
		calls.push(line);
		if (line.includes("get_app_container")) return ok("/data/Example.app\n");
		if (line.startsWith("plutil")) return ok("Example\n");
		return ok(opts.log ?? '{"eventMessage":"boom"}\n');
	};
	const reports = opts.reports ?? {};
	const deps: NativeLogDeps = {
		exec,
		adb: "adb",
		reportsDir: "/r",
		fs: {
			listReports: () => Object.entries(reports).map(([name, r]) => ({ name, mtimeMs: r.mtimeMs })),
			copy: () => {},
			write: () => {},
		},
	};
	const readFile = (path: string) => reports[path.slice("/r/".length)]?.text ?? "";
	return { deps, calls, readFile };
}

const service = (fake: ReturnType<typeof iosDeps>, held = () => true, leasedAt?: number) =>
	createDeviceLogService({
		...(leasedAt === undefined ? {} : { leasedAt: () => leasedAt }),
		deps: fake.deps,
		device: { platform: "ios", id: "U-1" },
		held,
		now: () => NOW,
		readFile: fake.readFile,
	});

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

describe("device log window service", () => {
	test("answers the app's log over the last lastMs of this machine's clock", async () => {
		const fake = iosDeps();
		expect(await service(fake).window(request)).toEqual({
			success: true,
			data: { log: '{"eventMessage":"boom"}\n', reports: [], tail: [], problems: [] },
		});
		const show = fake.calls.find((c) => c.includes("log show")) ?? "";
		expect(show).toContain("spawn U-1");
		expect(show).toContain("--last 18s");
	});

	test("without an app it answers the whole device's window and this simulator's reports", async () => {
		const fake = iosDeps({
			reports: {
				"Anything-1.ips": { mtimeMs: NOW, text: MINE },
				"Host-1.ips": { mtimeMs: NOW, text: "no simulator here" },
			},
		});
		const { app: _app, ...whole } = request;
		const answered = await service(fake).window(whole);
		if (!answered.success) throw new Error(answered.error.message);
		expect(answered.data.log).toBe('{"eventMessage":"boom"}\n');
		expect(answered.data.reports.map((r) => r.name)).toEqual(["Anything-1.ips"]);
		expect(fake.calls).toHaveLength(1);
		expect(fake.calls[0]).toContain("xcrun simctl spawn U-1 log show");
		expect(fake.calls[0]).not.toContain("--predicate");
		expect(fake.calls[0]).not.toContain("--debug");
	});

	test("without an app it is still refused for another device, and still capped", async () => {
		const fake = iosDeps({ log: "y".repeat(DEVICE_LOG_MAX_BYTES * 2) });
		const { app: _app, ...whole } = request;
		expect(await service(fake).window({ ...whole, device: "U-2" })).toMatchObject({ success: false });
		const answered = await service(fake).window(whole);
		expect(answered.success && bytes(answered.data.log ?? "") <= DEVICE_LOG_MAX_BYTES).toBe(true);
	});

	test("a log show that outlasts the caller's wait still answers in time, with the crash reports and why", async () => {
		const fake = iosDeps({ reports: { "Example-1.ips": { mtimeMs: NOW, text: MINE } } });
		const run = fake.deps.exec;
		// a clock only the command moves: how busy the machine running this test is does not count
		let clock = 0;
		using _now = spyOn(performance, "now").mockImplementation(() => clock);
		// like `bunExec`: a command is killed at its limit
		fake.deps.exec = async (cmd, opts) => {
			if (!cmd.includes("show")) return run(cmd, opts);
			clock += opts?.timeoutMs ?? 60_000;
			return { exitCode: 143, stdout: "", stderr: "" };
		};
		const wait = 400;
		const answered = await service(fake).window({ ...request, timeoutMs: wait });
		expect(clock).toBeGreaterThan(0);
		expect(clock).toBeLessThan(wait);
		if (!answered.success) throw new Error(answered.error.message);
		expect(answered.data.reports.map((r) => r.name)).toEqual(["Example-1.ips"]);
		expect(answered.data.log).toBeUndefined();
		expect(answered.data.problems.join("\n")).toMatch(/log show: .*timed out after/);
	});

	test("a logcat that outlasts the caller's wait still answers the crash buffer, with why", async () => {
		const fake = iosDeps();
		fake.deps.exec = async (cmd, opts) => {
			if (cmd.includes("crash")) return ok("FATAL EXCEPTION\n");
			await Bun.sleep(opts?.timeoutMs ?? 60_000);
			return { exitCode: 143, stdout: "", stderr: "" };
		};
		const android = createDeviceLogService({
			deps: fake.deps,
			device: { platform: "android", id: "U-1" },
			held: () => true,
		});
		const answered = await android.window({ device: "U-1", lastMs: 1_000, timeoutMs: 400 });
		if (!answered.success) throw new Error(answered.error.message);
		expect(answered.data.log).toContain("FATAL EXCEPTION");
		expect(answered.data.problems.join("\n")).toMatch(/logcat: .*timed out after/);
	});

	test("the window starts no earlier than the lease: log and crash reports from before it are left out", async () => {
		const fake = iosDeps({
			reports: {
				"Example-old.ips": { mtimeMs: NOW - 61_000, text: MINE },
				"Example-new.ips": { mtimeMs: NOW - 1_000, text: MINE },
			},
		});
		const answered = await service(fake, () => true, NOW - 60_000).window({ ...request, lastMs: 3_600_000 });
		if (!answered.success) throw new Error(answered.error.message);
		expect(answered.data.reports.map((r) => r.name)).toEqual(["Example-new.ips"]);
		expect(fake.calls.find((c) => c.includes("log show"))).toContain("--last 60s");
	});

	test("a window inside the lease is read as asked, its slack never reaching before the lease", async () => {
		const early = iosDeps();
		await service(early, () => true, NOW - 3_600_000).window(request);
		expect(early.calls.find((c) => c.includes("log show"))).toContain("--last 18s");
		const fresh = iosDeps();
		await service(fresh, () => true, NOW - 14_000).window(request);
		expect(fresh.calls.find((c) => c.includes("log show"))).toContain("--last 14s");
	});

	test.each([
		["within the lease", NOW - 60_000, "982.600", "940.000"],
		["reaching before it", NOW - 9_000, "991.000", "991.000"],
	])("Android reads both buffers no earlier than the lease: a window %s", async (_name, leasedAt, main, crash) => {
		const fake = iosDeps();
		const android = createDeviceLogService({
			deps: fake.deps,
			device: { platform: "android", id: "U-1" },
			held: () => true,
			leasedAt: () => leasedAt,
			now: () => NOW,
		});
		await android.window({ device: "U-1", lastMs: 12_400 });
		expect(fake.calls.find((c) => c.includes(" crash "))).toContain(`-T ${crash}`);
		expect(fake.calls.find((c) => !c.includes(" crash "))).toContain(`-T ${main}`);
	});

	test("past ten crash reports the newest are kept, whatever order they are listed in, and the rest counted", async () => {
		// ages in seconds, listed out of order as `readdir` may
		const ages = [3, 11, 0, 7, 12, 1, 9, 5, 2, 10, 4, 8, 6];
		const reports = Object.fromEntries(
			ages.map((age) => [`Example-${age}.ips`, { mtimeMs: NOW - age * 1000, text: MINE }])
		);
		const fake = iosDeps({ reports });
		const answered = await service(fake).window({ ...request, lastMs: 60_000 });
		if (!answered.success) throw new Error(answered.error.message);
		expect(answered.data.reports.map((r) => r.name)).toEqual(
			[9, 8, 7, 6, 5, 4, 3, 2, 1, 0].map((age) => `Example-${age}.ips`)
		);
		expect(answered.data.problems).toContain("native log: left out 3 older crash report(s), 10 are sent at most");
	});

	test.each([
		["asked to keep to the window", true, "982.600"],
		["not asked", undefined, "940.000"],
	])("Android reads the crash buffer from the window's start when %s", async (_name, crashWindow, crash) => {
		const fake = iosDeps();
		const android = createDeviceLogService({
			deps: fake.deps,
			device: { platform: "android", id: "U-1" },
			held: () => true,
			leasedAt: () => NOW - 60_000,
			now: () => NOW,
		});
		await android.window({ device: "U-1", lastMs: 12_400, ...(crashWindow ? { crashWindow } : {}) });
		expect(fake.calls.find((c) => c.includes(" crash "))).toContain(`-T ${crash}`);
	});

	test("level error narrows the predicate", async () => {
		const fake = iosDeps();
		await service(fake).window({ ...request, level: "error" });
		expect(fake.calls.find((c) => c.includes("log show"))).toContain("messageType == fault");
	});

	test.each([
		["another device", { ...request, device: "U-2" }, () => true],
		["a lease no longer held", request, () => false],
	])("refuses %s as E_BAD_REQUEST without running anything", async (_name, params, held) => {
		const fake = iosDeps();
		expect(await service(fake, held).window(params)).toMatchObject({
			success: false,
			error: { code: "E_BAD_REQUEST", detail: { reason: "not_leased" } },
		});
		expect(fake.calls).toEqual([]);
	});

	test.each([
		undefined,
		{ ...request, app: "x; reboot" },
		{ ...request, lastMs: -1 },
		{ device: "U-1", app: "dev.example.app" },
	])("refuses malformed params %p", async (params) => {
		const fake = iosDeps();
		expect(await service(fake).window(params)).toMatchObject({ success: false, error: { code: "E_BAD_REQUEST" } });
		expect(fake.calls).toEqual([]);
	});

	test("an oversize log keeps its end, with a marker, inside the cap", async () => {
		const fake = iosDeps({ log: `first\n${"é".repeat(DEVICE_LOG_MAX_BYTES)}\nlast\n` });
		const answered = await service(fake).window(request);
		if (!answered.success) throw new Error(answered.error.message);
		const log = answered.data.log ?? "";
		expect(log.startsWith("--- truncated:")).toBe(true);
		expect(log.endsWith("last\n")).toBe(true);
		expect(log).not.toContain("first");
		expect(bytes(log)).toBeLessThanOrEqual(DEVICE_LOG_MAX_BYTES);
	});

	test("crash reports share what the log left of the cap, keeping their start", async () => {
		const fake = iosDeps({
			log: "x".repeat(1_500_000),
			reports: {
				"Example-1.ips": { mtimeMs: NOW - 1_000, text: `HEAD1${MINE}${"a".repeat(3_000_000)}` },
				"Example-2.ips": { mtimeMs: NOW, text: `HEAD2${MINE}${"b".repeat(1000)}` },
			},
		});
		const answered = await service(fake).window(request);
		if (!answered.success) throw new Error(answered.error.message);
		const { log, reports } = answered.data;
		expect(reports.map((r) => r.name)).toEqual(["Example-1.ips", "Example-2.ips"]);
		expect(reports[0]?.text.startsWith("HEAD1")).toBe(true);
		expect(reports[0]?.text).toContain("--- truncated:");
		// the newest takes its share first: it is whole, the older one has what is left
		expect(reports[1]?.text.endsWith("b".repeat(1000))).toBe(true);
		const total = [log ?? "", ...reports.map((r) => r.text)].reduce((sum, text) => sum + bytes(text), 0);
		expect(total).toBeLessThanOrEqual(DEVICE_LOG_MAX_BYTES + 200);
	});

	test("only a crash report naming this simulator is sent; the others are counted", async () => {
		const report = (text: string) => ({ mtimeMs: NOW, text });
		const fake = iosDeps({
			reports: {
				"Example-mine.ips": report(MINE),
				"Example-path.ips": report('"procPath":"\\/x\\/CoreSimulator\\/Devices\\/U-1\\/a"'),
				"Example-theirs.ips": report('"coalitionName":"com.apple.CoreSimulator.SimDevice.U-9"'),
				"Example-host.ips": report('"procPath":"/Applications/Example.app/Contents/MacOS/Example"'),
			},
		});
		const answered = await service(fake).window(request);
		if (!answered.success) throw new Error(answered.error.message);
		expect(answered.data.reports.map((r) => r.name)).toEqual(["Example-mine.ips", "Example-path.ips"]);
		expect(answered.data.problems).toEqual(["native log: left out 2 crash report(s) that do not name this simulator"]);
	});
});

describe("writeDeviceLog", () => {
	const scratch = () => mkdtempSync(join(tmpdir(), "device-log-"));

	test("writes native.log and reports into the attempt directory", () => {
		const out = join(scratch(), "attempt-1");
		const written = writeDeviceLog(out, {
			log: "boom\n",
			reports: [{ name: "Example-1.ips", text: "crash" }],
			tail: ["t"],
			problems: ["p"],
		});
		expect(written).toEqual({ files: ["native.log", "Example-1.ips"], tail: ["t"], problems: ["p"] });
		expect(readFileSync(join(out, "native.log"), "utf8")).toBe("boom\n");
		expect(readFileSync(join(out, "Example-1.ips"), "utf8")).toBe("crash");
	});

	test("takes only a bare .ips name from the serving machine", () => {
		const root = scratch();
		const out = join(root, "attempt-1");
		const names = ["../escape.ips", "/abs.ips", "results.jsonl", ".hidden.ips"];
		const written = writeDeviceLog(out, {
			reports: names.map((name) => ({ name, text: "x" })),
			tail: [],
			problems: [],
		});
		expect(written.files).toEqual([]);
		expect(written.problems).toHaveLength(4);
		expect(existsSync(join(root, "escape.ips"))).toBe(false);
		expect(existsSync(out) ? readdirSync(out) : []).toEqual([]);
	});
});
