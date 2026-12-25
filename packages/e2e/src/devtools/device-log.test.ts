import { describe, expect, test } from "bun:test";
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

const service = (fake: ReturnType<typeof iosDeps>, held = () => true) =>
	createDeviceLogService({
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
				"Example-1.ips": { mtimeMs: NOW, text: `HEAD1${MINE}${"a".repeat(3_000_000)}` },
				"Example-2.ips": { mtimeMs: NOW, text: `HEAD2${MINE}${"b".repeat(1000)}` },
			},
		});
		const answered = await service(fake).window(request);
		if (!answered.success) throw new Error(answered.error.message);
		const { log, reports } = answered.data;
		expect(reports.map((r) => r.name)).toEqual(["Example-1.ips", "Example-2.ips"]);
		expect(reports[0]?.text.startsWith("HEAD1")).toBe(true);
		expect(reports[0]?.text).toContain("--- truncated:");
		expect(reports[1]?.text).toContain("--- truncated:");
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
