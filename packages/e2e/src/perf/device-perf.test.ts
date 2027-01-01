import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2eError } from "../errors";
import { createDevicePerf, type PerfExec, perfStartFor, spawnWarden } from "./device-perf";

const ok = (result: unknown) => ({
	code: 0,
	stdout: JSON.stringify({ ok: true, command: "perf", result }),
	stderr: "",
});

function setup(metrics: Record<string, unknown>, budgets = {}) {
	const root = mkdtempSync(join(tmpdir(), "perf-"));
	const sessionDir = join(root, "session");
	require("node:fs").mkdirSync(sessionDir);
	const reportPath = join(sessionDir, "report.json");
	const report = {
		version: 1,
		sessionId: "s1",
		durationMs: 1000,
		banners: [],
		summary: [],
		findings: [],
		marks: [],
		next: [],
		metrics: { topFunctions: [], ...metrics },
	};
	writeFileSync(reportPath, JSON.stringify(report));
	writeFileSync(join(sessionDir, "report.md"), "# report");
	const calls: string[][] = [];
	const exec: PerfExec = async (argv) => {
		calls.push([...argv]);
		if (argv[1] === "start") return ok({ sessionId: "s1" });
		if (argv[1] === "stop") return ok({ sessionId: "s1", dir: sessionDir, reportPath, report });
		return ok({});
	};
	const files = new Set<string>();
	const attempt = join(root, "attempt");
	const perf = createDevicePerf({ exec, udid: "U1", budgets, attemptDir: () => attempt, addFile: (f) => files.add(f) });
	return { perf, calls, files, attempt };
}

describe("device.perf", () => {
	test("start passes flags and the udid", async () => {
		const { perf, calls } = setup({});
		expect(await perf.start({ react: true, native: "perfetto", maxDurationMs: 45_000, relaunch: true })).toEqual({
			sessionId: "s1",
		});
		expect(calls[0]).toEqual([
			"perf",
			"start",
			"--json",
			"--udid",
			"U1",
			"--react",
			"--native=perfetto",
			"--relaunch",
			"--max-duration",
			"45s",
		]);
		expect(perf.active).toBe(true);
	});

	test("mark sends the label", async () => {
		const { perf, calls } = setup({});
		await perf.mark("scroll");
		expect(calls[0]?.slice(-1)).toEqual(["scroll"]);
	});

	test("stop copies the report under perf/ and records the files", async () => {
		const { perf, files, attempt } = setup({ jankPct: 1 });
		await perf.start();
		const report = await perf.stop();
		expect(report.reportPath).toBe(join(attempt, "perf", "report.json"));
		expect(existsSync(join(attempt, "perf", "report.md"))).toBe(true);
		expect(JSON.parse(readFileSync(join(attempt, "perf", "session.json"), "utf8")).sessionId).toBe("s1");
		expect([...files].sort()).toEqual(["perf/report.json", "perf/report.md", "perf/session.json"]);
		expect(perf.active).toBe(false);
	});

	test("a breach throws PERF_BUDGET naming metric, value, budget and report", async () => {
		const { perf, attempt } = setup({ jankPct: 12 }, { jankPct: 5 });
		await perf.start();
		const error = await perf.stop().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(E2eError);
		expect((error as E2eError).code).toBe("PERF_BUDGET");
		expect((error as E2eError).message).toContain("jankPct: 12 > budget 5");
		expect((error as E2eError).message).toContain(join(attempt, "perf", "report.json"));
	});

	test("per-spec budgets override the suite's", async () => {
		const { perf } = setup({ jankPct: 12 }, { jankPct: 5 });
		await perf.start();
		expect((await perf.stop({ budgets: { jankPct: 20 } })).metrics.jankPct).toBe(12);
	});

	test("a failed warden call is a SESSION error with the cause", async () => {
		const exec: PerfExec = async () => ({
			code: 1,
			stdout: JSON.stringify({ ok: false, error: { code: "session_active", message: "busy" } }),
			stderr: "",
		});
		const perf = createDevicePerf({ exec, udid: "U", budgets: {}, attemptDir: () => undefined });
		await expect(perf.start()).rejects.toThrow("session_active: busy");
	});

	test("without WARDEN_BIN it says so", async () => {
		const perf = createDevicePerf({
			exec: async () => ok({}),
			udid: "U",
			budgets: {},
			attemptDir: () => undefined,
			unavailable: "no bin",
		});
		await expect(perf.mark("x")).rejects.toThrow("device.perf unavailable: no bin");
	});
});

describe("device.perf on a host's device", () => {
	const HOST = { name: "mini", lease: "R1", app: "com.acme.app" };
	const report = { version: 1, sessionId: "s1", marks: [], metrics: { topFunctions: [], jankPct: 40 } };

	/** `fetched`: what `host fetch` leaves here; undefined = it fails. The host's own paths name a file that exists here. */
	function onHost(fetched: boolean, budgets = {}) {
		const root = mkdtempSync(join(tmpdir(), "perf-host-"));
		const local = join(root, "local");
		mkdirSync(local);
		writeFileSync(join(local, "report.json"), JSON.stringify(report));
		writeFileSync(join(local, "report.md"), "# fetched");
		const decoy = join(root, "host-path");
		mkdirSync(decoy);
		writeFileSync(join(decoy, "report.json"), "laptop file");
		writeFileSync(join(decoy, "report.md"), "laptop file");
		const calls: string[][] = [];
		const exec: PerfExec = async (argv) => {
			calls.push([...argv]);
			if (argv[0] === "host") {
				return fetched
					? { code: 0, stdout: JSON.stringify({ host: "mini", session: "s1", dir: local }, null, 2), stderr: "" }
					: { code: 1, stdout: "", stderr: "mini: no lease of yours" };
			}
			if (argv[3] === "start") return ok({ sessionId: "s1" });
			if (argv[3] === "stop") {
				return ok({ sessionId: "s1", dir: decoy, reportPath: join(decoy, "report.json"), report });
			}
			return ok({});
		};
		const attempt = join(root, "attempt");
		const perf = createDevicePerf({ exec, udid: "U1", budgets, attemptDir: () => attempt, host: HOST });
		return { perf, calls, attempt };
	}

	test("runs the host's warden perf on its lease, naming the app, and fetches the session before the spec ends", async () => {
		const { perf, calls, attempt } = onHost(true);
		await perf.start({ metrics: true });
		await perf.mark("add todo");
		const result = await perf.stop();
		const device = ["--json", "--lease", "R1", "--app", "com.acme.app"];
		expect(calls).toEqual([
			["--host", "mini", "perf", "start", ...device, "--metrics"],
			["--host", "mini", "perf", "mark", ...device, "add todo"],
			["--host", "mini", "perf", "stop", ...device],
			["host", "fetch", "mini", "perf", "s1", "--json"],
		]);
		expect(result.reportPath).toBe(join(attempt, "perf", "report.json"));
		expect(readFileSync(join(attempt, "perf", "report.md"), "utf8")).toBe("# fetched");
	});

	test("a failed fetch keeps the report and budgets, says why, and never reads the host's paths here", async () => {
		const { perf, attempt } = onHost(false, { jankPct: 30 });
		await perf.start();
		const error = await perf.stop().catch((e: unknown) => e);
		expect((error as E2eError).code).toBe("PERF_BUDGET");
		expect(JSON.parse(readFileSync(join(attempt, "perf", "report.json"), "utf8"))).toEqual(report);
		expect(existsSync(join(attempt, "perf", "report.md"))).toBe(false);
		const session: unknown = JSON.parse(readFileSync(join(attempt, "perf", "session.json"), "utf8"));
		expect(session).toEqual({ sessionId: "s1", host: "mini", fetchError: "mini: no lease of yours" });
	});
});

describe("perfStartFor", () => {
	test("all, a list, nothing known", () => {
		expect(perfStartFor(["all"])).toEqual({ all: true });
		expect(perfStartFor(["react", "js", "x"])).toEqual({ js: true, react: true });
		expect(perfStartFor([])).toEqual({});
	});
});

describe("spawnWarden", () => {
	const printEnv = [
		process.execPath,
		"-e",
		"console.log(JSON.stringify([process.env.BUN_BE_BUN ?? null, process.env.WARDEN_SPAWN_PROBE ?? null]))",
	];

	test("the child gets the env as it is now, never BUN_BE_BUN (a compiled warden would start as bun)", async () => {
		const exec = spawnWarden(printEnv.slice(0, 1), () => ({
			BUN_BE_BUN: "1",
			WARDEN_SPAWN_PROBE: "now",
			PATH: process.env.PATH,
		}));
		const result = await exec(printEnv.slice(1));
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual([null, "now"]);
	});

	test("defaults to process.env read at spawn time, not the env the process started with", async () => {
		process.env.WARDEN_SPAWN_PROBE = "set-after-start";
		try {
			const result = await spawnWarden(printEnv.slice(0, 1))(printEnv.slice(1));
			expect(JSON.parse(result.stdout)[1]).toBe("set-after-start");
		} finally {
			delete process.env.WARDEN_SPAWN_PROBE;
		}
	});
});
