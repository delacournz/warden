import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JSON_CONFIG_FILE } from "@delacour/warden-core/builds/config";
import type { Exec, ExecOptions, ExecResult } from "@delacour/warden-core/exec";
import { simctlDevicesJson } from "@delacour/warden-core/providers/ios.fixture";
import { allowAutoGc, autoGcConsidered, autoGcOrder } from "../autogc.testing";
import { fakeSimctl, OWNER_ENV, wardenSim } from "../simctl.testing";
import { scriptedUi, type TestContext, testContext } from "../testing";
import { createBatchCommand, defaultBatchDeps, openOnDevices, socketEnv, startRecordings } from "./batch";
import { harness } from "./batch.testing";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

function setup(argv: string[]): TestContext {
	ctx = testContext(argv, { exec: fakeSimctl([wardenSim(1, "Booted"), wardenSim(2, "Booted")]) });
	ctx.env = { ...ctx.env, ...OWNER_ENV };
	return ctx;
}

async function waitFor(cond: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(1);
}

type BatchJson = {
	batchId: string;
	cmd: string[];
	startedAt: number;
	endedAt: number;
	ok: boolean;
	devices: Array<{ worker: number; udid: string; name: string; video?: string; videoStartedAt?: number }>;
	jobs: Array<{
		job: string;
		worker: number;
		udid: string;
		seq: number;
		attempt: number;
		startedAt: number;
		endedAt: number;
		exitCode: number;
		screenshot?: string;
		logDrainMs?: number;
	}>;
};

/**
 * Fake the build + install side of `--app` on top of `base` (simctl inventory): the project's
 * fingerprint command prints `native`, the Release build drops an .app into `Release-iphonesimulator`,
 * and the app starts installed so a clean install has something to uninstall. `calls` logs the
 * build and every install/uninstall.
 */
function releaseExec(base: Exec, root: string, native: string, calls: string[]): Exec {
	const done = (stdout = "", exitCode = 0): ExecResult => ({ exitCode, stdout, stderr: "" });
	let installed = true;
	return async (cmd, opts) => {
		const line = cmd.join(" ");
		const canned: Record<string, string> = {
			"sh -c fp ios": native,
			"git ls-files -z -m": "",
			"git ls-files": "? src/a.ts\0",
		};
		const hit = Object.keys(canned).find((prefix) => line.startsWith(prefix));
		if (hit) return done(canned[hit]);
		if (line === "sh -c build-release") {
			calls.push(line);
			const products = join(root, "ios", "build", "Build", "Products", "Release-iphonesimulator");
			mkdirSync(join(products, "S.app"), { recursive: true });
			return done();
		}
		const verb = cmd[0] === "xcrun" ? cmd[2] : undefined;
		if (verb === "get_app_container") return installed ? done("/container") : done("", 1);
		if (verb === "install" || verb === "uninstall") {
			calls.push(line);
			installed = verb === "install";
			return done();
		}
		return base(cmd, opts);
	};
}

describe("warden batch", () => {
	test("fans jobs over the leased devices with per-job argv + env, logs, releases, exit 0", async () => {
		const c = setup(["ios", "--count", "2", "--jobs", "a,b,c", "--", "run", "{job}", "--on={udid}", "w{worker}s{seq}"]);
		const h = harness();
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		const jobs = h.jobs();
		expect(jobs.map((j) => j.opts.env.WARDEN_JOB)).toEqual(["a", "b", "c"]);
		const a = jobs[0];
		const udid = a?.opts.env.WARDEN_UDID;
		expect(a?.cmd).toEqual(["run", "a", `--on=${udid}`, `w${a?.opts.env.WARDEN_WORKER}s0`]);
		expect(a?.opts.env.WARDEN_DEVICE_NAME).toBeString();
		const leaseIds = jobs.map((j) => j.opts.env.WARDEN_LEASE_ID);
		expect(leaseIds.every((id) => typeof id === "string" && id !== "")).toBe(true);
		expect(a?.opts.env.WARDEN_LEASE_IDS?.split(",")).toContain(a?.opts.env.WARDEN_LEASE_ID);
		expect(a?.opts.env.WARDEN_JOB_SEQ).toBe("0");
		expect(a?.opts.env.WARDEN_UDIDS?.split(",").sort()).toEqual(["U1", "U2"]);
		expect(a?.opts.env.WARDEN_SESSION_ID).toBe("me");
		const batchDir = join(c.env.WARDEN_HOME ?? "", "batches", "b1");
		expect(a?.opts.env.WARDEN_BATCH_DIR).toBe(batchDir);
		expect(a?.opts.log).toBe(join(batchDir, "logs", `${a?.opts.env.WARDEN_WORKER}-0-a.log`));
		expect(h.dirs).toContain(join(batchDir, "logs"));
		expect(a?.opts.cwd).toBe(c.cwd);
		const summary = JSON.parse(h.files.get(join(batchDir, "batch.json")) ?? "{}") as BatchJson;
		expect(summary).toMatchObject({ batchId: "b1", ok: true, cmd: ["run", "{job}", "--on={udid}", "w{worker}s{seq}"] });
		expect(summary.devices.map((d) => d.udid).sort()).toEqual(["U1", "U2"]);
		expect(summary.jobs.map((j) => j.job).sort()).toEqual(["a", "b", "c"]);
		expect(summary.jobs[0]).toMatchObject({ attempt: 0, exitCode: 0 });
		expect(c.db.listLeases()).toEqual([]);
		expect(h.signals.size).toBe(0);
		expect(c.stderr.join("\n")).toContain("3/3 passed");
	});

	test("a failing job (after --retry) → exit 1; retried on the same worker", async () => {
		const c = setup(["ios", "--jobs", "ok,bad", "--retry", "1", "--", "x", "{job}"]);
		const h = harness({ exitCodes: { bad: 4 } });
		expect(await createBatchCommand(h.deps).run(c)).toBe(1);
		const bad = h.jobs().filter((j) => j.opts.env.WARDEN_JOB === "bad");
		expect(bad.map((j) => j.opts.env.WARDEN_JOB_SEQ)).toEqual(["1", "2"]);
		expect(c.db.listLeases()).toEqual([]);
	});

	test("a job that exits non-zero gets a screenshot next to its log, recorded in batch.json", async () => {
		const c = setup(["ios", "--jobs", "ok,bad", "--", "x", "{job}"]);
		const h = harness({ exitCodes: { bad: 4 } });
		expect(await createBatchCommand(h.deps).run(c)).toBe(1);
		const logs = join(c.env.WARDEN_HOME ?? "", "batches", "b1", "logs");
		const bad = h.jobs().find((j) => j.opts.env.WARDEN_JOB === "bad");
		const png = join(logs, `${bad?.opts.env.WARDEN_WORKER}-${bad?.opts.env.WARDEN_JOB_SEQ}-bad.png`);
		expect(bad?.opts.log).toBe(png.replace(/\.png$/, ".log"));
		expect(h.shots).toEqual([`ios ${bad?.opts.env.WARDEN_UDID} ${png}`]);
		const summary = JSON.parse(h.files.get(join(logs, "..", "batch.json")) ?? "{}") as BatchJson;
		expect(summary.jobs.find((j) => j.job === "bad")?.screenshot).toBe(png);
		expect(summary.jobs.find((j) => j.job === "ok")).not.toHaveProperty("screenshot");
	});

	test("each failed retry attempt gets its own screenshot", async () => {
		const c = setup(["ios", "--jobs", "bad", "--retry", "1", "--", "x", "{job}"]);
		const h = harness({ exitCodes: { bad: 4 } });
		expect(await createBatchCommand(h.deps).run(c)).toBe(1);
		expect(h.shots).toHaveLength(2);
		expect(new Set(h.shots).size).toBe(2);
	});

	test("with --passes the screenshot is named after the failing pass's log", async () => {
		const c = setup(["ios", "--jobs", "bad", "--passes", "2", "--", "x", "{job}"]);
		const h = harness({ exitCodeFor: (env) => (env.WARDEN_PASS === "1" ? 3 : 0) });
		expect(await createBatchCommand(h.deps).run(c)).toBe(1);
		expect(h.shots).toHaveLength(1);
		expect(h.shots[0]).toMatch(/-bad\.pass1\.png$/);
	});

	test("a failing or throwing screenshot never fails the batch or lands in batch.json", async () => {
		for (const mode of ["fail", "throw"] as const) {
			const c = setup(["ios", "--jobs", "bad", "--", "x", "{job}"]);
			const h = harness({ exitCodes: { bad: 4 }, screenshot: mode });
			expect(await createBatchCommand(h.deps).run(c)).toBe(1);
			const doc = JSON.parse(
				h.files.get(join(c.env.WARDEN_HOME ?? "", "batches", "b1", "batch.json")) ?? "{}"
			) as BatchJson;
			expect(doc.jobs[0]).toMatchObject({ job: "bad", exitCode: 4 });
			expect(doc.jobs[0]).not.toHaveProperty("screenshot");
			c.cleanup();
		}
	});

	test("green jobs take no screenshot", async () => {
		const c = setup(["ios", "--jobs", "a", "--", "x", "{job}"]);
		const h = harness();
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(h.shots).toEqual([]);
	});

	test("--passes N: a job passes only after N consecutive green runs; the first red one stops it", async () => {
		const c = setup(["ios", "--jobs", "ok,flaky", "--passes", "2", "--", "x", "{job}"]);
		const h = harness({ exitCodeFor: (env) => (env.WARDEN_JOB === "flaky" && env.WARDEN_PASS === "1" ? 5 : 0) });
		expect(await createBatchCommand(h.deps).run(c)).toBe(1);
		const runs = h.jobs().map((j) => `${j.opts.env.WARDEN_JOB}:${j.opts.env.WARDEN_PASS}`);
		expect(runs.sort()).toEqual(["flaky:0", "flaky:1", "ok:0", "ok:1"]);
		const okLogs = h
			.jobs()
			.filter((j) => j.opts.env.WARDEN_JOB === "ok")
			.map((j) => j.opts.log.split("/").at(-1));
		expect(okLogs).toEqual([expect.stringMatching(/-0-ok\.pass0\.log$/), expect.stringMatching(/-0-ok\.pass1\.log$/)]);
		const summary = JSON.parse(h.files.get(join(c.env.WARDEN_HOME ?? "", "batches", "b1", "batch.json")) ?? "{}");
		expect(summary.jobs.find((j: { job: string }) => j.job === "flaky").exitCode).toBe(5);
	});

	test("--passes must be >= 1", async () => {
		const c = setup(["ios", "--jobs", "a", "--passes", "0", "--", "x"]);
		expect(await createBatchCommand(harness().deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("--passes");
	});

	test("--jobs-from file and stdin (-)", async () => {
		const c = setup(["ios", "--jobs-from", "jobs.txt", "--", "x"]);
		const h = harness();
		h.files.set(join(c.cwd, "jobs.txt"), "one\n# no\ntwo\n");
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(h.jobs().map((j) => j.opts.env.WARDEN_JOB)).toEqual(["one", "two"]);

		c.argv = ["ios", "--jobs-from", "-", "--", "x"];
		c.readStdin = async () => "s1\ns2\n";
		const h2 = harness();
		expect(await createBatchCommand(h2.deps).run(c)).toBe(0);
		expect(h2.jobs().map((j) => j.opts.env.WARDEN_JOB)).toEqual(["s1", "s2"]);
	});

	test("usage errors → exit 1 before anything is claimed", async () => {
		for (const argv of [
			["ios", "--", "x"],
			["ios", "--jobs", "a", "--jobs-from", "f", "--", "x"],
			["ios", "--jobs", ",", "--", "x"],
			["ios", "--jobs", "a"],
			["ios", "--jobs", "a", "--retry", "-1", "--", "x"],
			["ios", "--jobs", "a", "--serve-ready", "tcp:1", "--", "x"],
			["ios", "--jobs", "a", "--serve", "s", "--serve-ready", "nope", "--", "x"],
			["ios", "--jobs", "a", "--serve", "s", "--serve-timeout", "soon", "--", "x"],
			["android", "--jobs", "a", "--record", "r", "--", "x"],
		]) {
			const c = setup(argv);
			const h = harness();
			expect(await createBatchCommand(h.deps).run(c)).toBe(1);
			expect(h.spawned).toEqual([]);
			expect(c.db.listLeases()).toEqual([]);
			ctx?.cleanup();
		}
		const c = setup(["android", "--jobs", "a", "--record", "r", "--", "x"]);
		await createBatchCommand(harness().deps).run(c);
		expect(c.stderr.join("\n")).toContain("--record is iOS-only");
	});

	test("--serve: own process group with the lease env, jobs wait for ready, then SIGTERM", async () => {
		const c = setup([
			"ios",
			"--count",
			"2",
			"--jobs",
			"a,b",
			"--serve",
			"bun metro",
			"--serve-ready",
			"tcp:8091",
			"--",
			"x",
		]);
		let polls = 0;
		const h = harness({ ready: () => ++polls >= 3 });
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		const serve = h.serve();
		expect(serve?.cmd).toEqual(["sh", "-c", "bun metro"]);
		expect(serve?.opts.env.WARDEN_UDIDS?.split(",").sort()).toEqual(["U1", "U2"]);
		expect(serve?.opts.log).toBe(join(c.env.WARDEN_HOME ?? "", "batches", "b1", "logs", "serve.log"));
		expect(h.probes).toHaveLength(3);
		expect(h.probes[0]).toEqual({ kind: "tcp", host: "127.0.0.1", port: 8091 });
		expect(h.events).toEqual(["serve:start", "job:a", "job:b", "serve:SIGTERM"]);
		expect(c.db.listLeases()).toEqual([]);
	});

	test("salient invocation: --label, --max, --port, --serve-timeout 20m, file: ready, --jobs-from -, --retry", async () => {
		const c = setup([
			"ios",
			"--count",
			"2",
			"--max",
			"5",
			"--profile",
			"iphone-17",
			"--label",
			"salient-e2e",
			"--port",
			"8091:20",
			"--serve",
			"bun session",
			"--serve-ready",
			"file:e2e-artifacts/batch/session.json",
			"--serve-timeout",
			"20m",
			"--jobs-from",
			"-",
			"--retry",
			"1",
			"--",
			"bun",
			"run-ios.ts",
			"--attach",
			"{job}",
			"--device",
			"{udid}",
		]);
		c.readStdin = async () => "qa-a\nqa-b\n";
		const h = harness({ exitCodes: { "qa-b": 1 } });
		let labels: Array<string | undefined> = [];
		const spawn = h.deps.spawn;
		h.deps.spawn = (cmd, o) => {
			labels = c.db.listLeases().map((l) => `${l.resource.kind}:${l.label}`);
			return spawn(cmd, o);
		};
		expect(await createBatchCommand(h.deps).run(c)).toBe(1);
		expect(labels.sort()).toEqual(["device:salient-e2e", "device:salient-e2e", "port:salient-e2e"]);
		expect(h.probes[0]).toEqual({ kind: "file", path: join(c.cwd, "e2e-artifacts/batch/session.json") });
		expect(h.serve()?.opts).toMatchObject({ group: true, cwd: c.cwd });
		expect(h.serve()?.opts.env.WARDEN_PORT_0).toBeDefined();
		const b = h.jobs().filter((j) => j.opts.env.WARDEN_JOB === "qa-b");
		expect(b.map((j) => j.opts.env.WARDEN_JOB_SEQ)).toEqual(["0", "1"]);
		expect(new Set(b.map((j) => j.opts.env.WARDEN_WORKER)).size).toBe(1);
		expect(b[0]?.cmd).toEqual(["bun", "run-ios.ts", "--attach", "qa-b", "--device", b[0]?.opts.env.WARDEN_UDID ?? ""]);
		expect(c.db.listLeases()).toEqual([]);
	});

	test("serve that dies at once fails the run even when the ready check passes (a stale server answers it)", async () => {
		const c = setup(["ios", "--jobs", "a", "--serve", "s", "--serve-ready", "http://127.0.0.1:4599/health", "--", "x"]);
		const h = harness({ ready: () => true, serveExitsAtStart: 1 });
		const log = join(c.env.WARDEN_HOME ?? "", "batches", "b1", "logs", "serve.log");
		h.files.set(log, "starting\nFailed to start server. Is port 4599 in use?\n");
		expect(await createBatchCommand(h.deps).run(c)).toBe(1);
		expect(h.jobs()).toEqual([]);
		const err = c.stderr.join("\n");
		expect(err).toContain("serve exited (1)");
		expect(err).toContain("Failed to start server. Is port 4599 in use?");
		expect(err).toContain("serve.log");
		expect(c.db.listLeases()).toEqual([]);
	});

	test("a ready URL that answers before serve is spawned warns that something is already listening", async () => {
		const c = setup(["ios", "--jobs", "a", "--serve", "s", "--serve-ready", "tcp:4599", "--", "x"]);
		const h = harness({ ready: () => true });
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(c.stderr.join("\n")).toContain("something is already listening on 4599");
	});

	test("no warning when nothing answered the ready check before serve started", async () => {
		const c = setup(["ios", "--jobs", "a", "--serve", "s", "--serve-ready", "tcp:4599", "--", "x"]);
		let polls = 0;
		const h = harness({ ready: () => ++polls >= 2 });
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(c.stderr.join("\n")).not.toContain("already listening");
	});

	test("serve that exits during the run fails it with `serve exited (code N)`, kills the jobs, runs no more", async () => {
		const c = setup(["ios", "--jobs", "a,b", "--serve", "s", "--serve-ready", "tcp:4599", "--", "x"]);
		let polls = 0;
		const h = harness({ manual: true, jobsExitOnKill: true, ready: () => ++polls >= 2 });
		const running = createBatchCommand(h.deps).run(c);
		await waitFor(() => h.jobs().length > 0);
		h.serve()?.finish(3);
		expect(await running).toBe(1);
		expect(c.stderr.join("\n")).toContain("serve exited (3) during the run");
		expect(h.jobs()).toHaveLength(1);
		expect(h.jobs()[0]?.kills).toContain("SIGTERM");
		expect(c.db.listLeases()).toEqual([]);
	});

	test("serve ignoring SIGTERM gets SIGKILL", async () => {
		const c = setup(["ios", "--jobs", "a", "--serve", "s", "--", "x"]);
		const h = harness({ serveExitsOnKill: false });
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(h.serve()?.kills).toEqual(["SIGTERM", "SIGKILL"]);
	});

	test("serve exits before ready → exit 1, no jobs, leases released", async () => {
		const c = setup(["ios", "--jobs", "a", "--serve", "s", "--serve-ready", "file:ready", "--", "x"]);
		const h = harness({ ready: () => false });
		const running = createBatchCommand(h.deps).run(c);
		await waitFor(() => h.serve() !== undefined);
		h.serve()?.finish(2);
		expect(await running).toBe(1);
		expect(h.jobs()).toEqual([]);
		expect(c.stderr.join("\n")).toContain("serve exited (2) before ready");
		expect(c.db.listLeases()).toEqual([]);
	});

	test("serve never ready → timeout → exit 1, serve killed", async () => {
		const c = setup([
			"ios",
			"--jobs",
			"a",
			"--serve",
			"s",
			"--serve-ready",
			"tcp:1",
			"--serve-timeout",
			"2s",
			"--",
			"x",
		]);
		const h = harness({ ready: () => false });
		let clock = c.now();
		c.now = () => {
			clock += 600;
			return clock;
		};
		expect(await createBatchCommand(h.deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("not ready after 2s");
		expect(h.serve()?.kills[0]).toBe("SIGTERM");
		expect(c.db.listLeases()).toEqual([]);
	});

	test("--record: one recording per device after serve is ready; stopped after serve; batch.json + tui.cast", async () => {
		const c = setup(["ios", "--count", "2", "--jobs", "a,b", "--serve", "s", "--record", "rec", "--", "x"]);
		const h = harness();
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		const rec = join(c.cwd, "rec");
		const order = h.events.map((e) => e.replace(/U\d/, "U"));
		expect(order.slice(0, 3)).toEqual([
			"serve:start",
			`record:U:${join(rec, "dev-0.mp4")}`,
			`record:U:${join(rec, "dev-1.mp4")}`,
		]);
		expect(order.slice(-3)).toEqual(["serve:SIGTERM", "record-stop:U", "record-stop:U"]);
		expect(h.jobs()[0]?.opts.env.WARDEN_BATCH_DIR).toBe(rec);
		expect(h.jobs()[0]?.opts.log?.startsWith(join(rec, "logs"))).toBe(true);
		const summary = JSON.parse(h.files.get(join(rec, "batch.json")) ?? "{}") as BatchJson;
		expect(summary.devices.map((d) => [d.worker, d.video, d.videoStartedAt])).toEqual([
			[0, "dev-0.mp4", 1_000_500],
			[1, "dev-1.mp4", 1_000_500],
		]);
		const cast = h.files.get(join(rec, "tui.cast")) ?? "";
		expect(JSON.parse(cast.split("\n")[0] ?? "{}")).toMatchObject({ version: 2 });
		expect(cast).toContain("warden batch");
		expect(c.db.listLeases()).toEqual([]);
	});

	test("SIGINT: running jobs get SIGINT, no new jobs, serve then recordings stop, exit 130", async () => {
		const c = setup(["ios", "--jobs", "a,b,c", "--serve", "s", "--record", "rec", "--", "x"]);
		const h = harness({ manual: true });
		const running = createBatchCommand(h.deps).run(c);
		await waitFor(() => h.jobs().length > 0);
		h.signals.get("SIGINT")?.();
		expect(h.jobs()[0]?.kills).toEqual(["SIGINT"]);
		h.jobs()[0]?.finish(130);
		expect(await running).toBe(130);
		expect(h.jobs()).toHaveLength(1);
		expect(h.events.slice(-2).map((e) => e.replace(/U\d/, "U"))).toEqual(["serve:SIGTERM", "record-stop:U"]);
		expect(c.db.listLeases()).toEqual([]);
	});

	test("TTY: live grid redraws on the terminal; --no-tui: plain lines", async () => {
		const c = setup(["ios", "--jobs", "a", "--", "x"]);
		const h = harness({ isTTY: true });
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(h.terminal.join("")).toContain("warden batch");
		expect(h.terminal.join("")).toContain("\u001b[?25h");
		expect(c.stderr.join("\n")).not.toContain("▶ a");

		c.argv = ["ios", "--jobs", "a", "--no-tui", "--", "x"];
		const h2 = harness({ isTTY: true });
		expect(await createBatchCommand(h2.deps).run(c)).toBe(0);
		expect(h2.terminal).toEqual([]);
		expect(c.stderr.join("\n")).toContain("▶ a");
	});

	test("TTY grid: redrawn at once on every event and on a 1 s tick, not ten times a second", async () => {
		let clock = 1_000_000;
		const c = setup(["ios", "--jobs", "a", "--", "x"]);
		c.now = () => clock;
		const h = harness({ isTTY: true, manual: true });
		const running = createBatchCommand(h.deps).run(c);
		await waitFor(() => h.jobs().length > 0);
		expect(h.tickers.filter((t) => t.ms < 1_000)).toEqual([]);
		const frames = h.tickers.filter((t) => t.ms === 1_000);
		expect(frames).toHaveLength(1);
		const draws = () => h.terminal.length;
		const afterStart = draws();
		expect(h.terminal.join("")).toContain("warden batch");

		frames[0]?.fn();
		expect(draws()).toBe(afterStart);

		clock += 1_000;
		frames[0]?.fn();
		expect(draws()).toBe(afterStart + 1);
		expect(h.terminal.at(-1)).toContain("1s");

		clock += 400;
		frames[0]?.fn();
		expect(draws()).toBe(afterStart + 1);

		h.jobs()[0]?.finish(0);
		expect(await running).toBe(0);
		expect(draws()).toBeGreaterThan(afterStart + 1);
		expect(frames[0]?.stopped).toBe(true);
	});

	test("a grandchild that keeps the job's pipes open does not hold up the job's exit", async () => {
		const c = setup(["ios", "--jobs", "a", "--", "x"]);
		const log = join(c.cwd, "job.log");
		const pidFile = join(c.cwd, "grandchild.pid");
		const proc = defaultBatchDeps.spawn(["sh", "-c", `sleep 30 & echo $! > ${pidFile}; echo hello`], {
			env: { PATH: c.env.PATH ?? process.env.PATH },
			log,
			cwd: c.cwd,
		});
		const started = performance.now();
		try {
			expect(await proc.exited).toBe(0);
			expect(performance.now() - started).toBeLessThan(1_500);
			// the held pipe shows up as the quiet window the drain sat out (13-6)
			expect(proc.logDrainMs?.()).toBeGreaterThanOrEqual(200);
			expect(readFileSync(log, "utf8")).toMatch(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\] hello\n$/);
		} finally {
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			if (pid > 0) process.kill(pid);
		}
	});

	test("how long each job's log drained after its exit lands in its batch.json entry, summed over passes (13-6)", async () => {
		const c = setup(["ios", "--jobs", "a", "--passes", "2", "--", "x"]);
		const h = harness({ logDrainMs: 12.4 });
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		const summary = JSON.parse(h.files.get(join(c.env.WARDEN_HOME ?? "", "batches", "b1", "batch.json")) ?? "{}");
		expect((summary as BatchJson).jobs.map((j) => j.logDrainMs)).toEqual([25]);

		const plain = setup(["ios", "--jobs", "a", "--", "x"]);
		const quiet = harness();
		expect(await createBatchCommand(quiet.deps).run(plain)).toBe(0);
		const doc = JSON.parse(quiet.files.get(join(plain.env.WARDEN_HOME ?? "", "batches", "b1", "batch.json")) ?? "{}");
		expect((doc as BatchJson).jobs[0]).not.toHaveProperty("logDrainMs");
	});

	test("--json: batch.json shape on stdout only", async () => {
		const c = setup(["ios", "--jobs", "a", "--json", "--", "x"]);
		const h = harness();
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		const out = JSON.parse(c.stdout.join("\n")) as BatchJson;
		expect(out).toMatchObject({ batchId: "b1", ok: true });
		expect(out.jobs).toHaveLength(1);
	});

	describe("headless", () => {
		/** Simulator.app shows both leased sims' windows; every close is logged into `events`. */
		function windowsExec(c: TestContext, events: string[]): void {
			const base = c.exec;
			const sims = [wardenSim(1, "Booted"), wardenSim(2, "Booted")];
			c.exec = async (cmd, opts) => {
				if (cmd[0] === "osascript") {
					const script = cmd[4] ?? "";
					if (script.includes("AXCloseButton")) events.push("close");
					const windows = sims.map((s) => ({ title: `${s.name} – iOS 26.5`, width: 400, height: 800 }));
					return {
						exitCode: 0,
						stdout: JSON.stringify({ screen: { x: 0, y: 0, width: 900, height: 900 }, windows }),
						stderr: "",
					};
				}
				if (cmd.join(" ") === "xcrun simctl list devices -j") {
					return { exitCode: 0, stdout: simctlDevicesJson({ "iOS-26-5": sims }), stderr: "" };
				}
				return base(cmd, opts);
			};
		}
		const darwin = process.platform === "darwin";

		test("--headless: windows closed at the claim, not looked for again when it booted nothing; WARDEN_HEADLESS=1; batch.json headless", async () => {
			const c = setup(["ios", "--count", "2", "--headless", "--jobs", "a", "--serve", "srv", "--", "x"]);
			const h = harness();
			windowsExec(c, h.events);
			expect(await createBatchCommand(h.deps).run(c)).toBe(0);
			expect(h.serve()?.opts.env.WARDEN_HEADLESS).toBe("1");
			expect(h.jobs()[0]?.opts.env.WARDEN_HEADLESS).toBe("1");
			const closes = h.events.filter((e) => e === "close").length;
			expect(closes).toBe(darwin ? 1 : 0);
			if (darwin) expect(h.events.lastIndexOf("close")).toBeLessThan(h.events.indexOf("job:a"));
			const batchDir = join(c.env.WARDEN_HOME ?? "", "batches", "b1");
			expect(JSON.parse(h.files.get(join(batchDir, "batch.json")) ?? "{}").headless).toBe(true);
		});

		test("--headless: a sim the claim booted can show its window late, so windows are closed again before the first job", async () => {
			ctx = testContext(["ios", "--headless", "--jobs", "a", "--", "x"], {
				exec: fakeSimctl([wardenSim(1, "Shutdown"), wardenSim(2, "Shutdown")]),
			});
			ctx.env = { ...ctx.env, ...OWNER_ENV };
			const c = ctx;
			const h = harness();
			windowsExec(c, h.events);
			expect(await createBatchCommand(h.deps).run(c)).toBe(0);
			expect(h.events.filter((e) => e === "close").length).toBe(darwin ? 2 : 0);
			if (darwin) expect(h.events.lastIndexOf("close")).toBeLessThan(h.events.indexOf("job:a"));
		});

		test("not headless: no window closed, batch.json headless false, WARDEN_HEADLESS unset", async () => {
			const c = setup(["ios", "--jobs", "a", "--", "x"]);
			const h = harness();
			windowsExec(c, h.events);
			expect(await createBatchCommand(h.deps).run(c)).toBe(0);
			expect(h.events).not.toContain("close");
			expect("WARDEN_HEADLESS" in (h.jobs()[0]?.opts.env ?? {})).toBe(false);
			const batchDir = join(c.env.WARDEN_HOME ?? "", "batches", "b1");
			expect(JSON.parse(h.files.get(join(batchDir, "batch.json")) ?? "{}").headless).toBe(false);
		});

		test("preset keychainAcl is WARDEN_KEYCHAIN_ACL in the job env; --no-keychain-acl / --keychain-acl beat it", async () => {
			const preset = setup(["smoke", "--jobs", "a"]);
			writeFileSync(
				join(preset.cwd, JSON_CONFIG_FILE),
				JSON.stringify({ keychainAcl: true, batches: { smoke: { platform: "ios", cmd: ["x"] } } })
			);
			const h1 = harness();
			expect(await createBatchCommand(h1.deps).run(preset)).toBe(0);
			expect(h1.jobs()[0]?.opts.env.WARDEN_KEYCHAIN_ACL).toBe("1");
			preset.cleanup();

			const off = setup(["smoke", "--jobs", "a", "--no-keychain-acl"]);
			writeFileSync(
				join(off.cwd, JSON_CONFIG_FILE),
				JSON.stringify({ batches: { smoke: { platform: "ios", keychainAcl: true, cmd: ["x"] } } })
			);
			const h2 = harness();
			expect(await createBatchCommand(h2.deps).run(off)).toBe(0);
			expect(h2.jobs()[0]?.opts.env.WARDEN_KEYCHAIN_ACL).toBe("0");
			off.cleanup();

			const flag = setup(["ios", "--jobs", "a", "--keychain-acl", "--", "x"]);
			const h3 = harness();
			expect(await createBatchCommand(h3.deps).run(flag)).toBe(0);
			expect(h3.jobs()[0]?.opts.env.WARDEN_KEYCHAIN_ACL).toBe("1");
			const plain = setup(["ios", "--jobs", "a", "--", "x"]);
			const h4 = harness();
			expect(await createBatchCommand(h4.deps).run(plain)).toBe(0);
			expect("WARDEN_KEYCHAIN_ACL" in (h4.jobs()[0]?.opts.env ?? {})).toBe(false);
		});

		test("preset headless (top-level default) applies; --no-headless beats it", async () => {
			const on = setup(["smoke", "--jobs", "a"]);
			writeFileSync(
				join(on.cwd, JSON_CONFIG_FILE),
				JSON.stringify({ headless: true, batches: { smoke: { platform: "ios", cmd: ["x"] } } })
			);
			const h1 = harness();
			expect(await createBatchCommand(h1.deps).run(on)).toBe(0);
			expect(h1.jobs()[0]?.opts.env.WARDEN_HEADLESS).toBe("1");
			on.cleanup();

			const off = setup(["smoke", "--jobs", "a", "--no-headless"]);
			off.env = { ...off.env, WARDEN_HEADLESS: "1" };
			writeFileSync(
				join(off.cwd, JSON_CONFIG_FILE),
				JSON.stringify({ batches: { smoke: { platform: "ios", headless: true, cmd: ["x"] } } })
			);
			const h2 = harness();
			expect(await createBatchCommand(h2.deps).run(off)).toBe(0);
			expect("WARDEN_HEADLESS" in (h2.jobs()[0]?.opts.env ?? {})).toBe(false);
		});
	});

	test("--app ensures the app on every device before serve and jobs", async () => {
		const c = setup(["ios", "--count", "2", "--jobs", "a,b", "--app", "--", "x"]);
		const h = harness();
		const seen: string[] = [];
		h.deps.ensureApp = async (_ctx, _owner, _platform, deviceId) => {
			seen.push(deviceId);
			return { success: true, data: { appPath: "/c/A.app", hash: "H", source: "cache", installed: true } };
		};
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(seen.sort()).toEqual(["U1", "U2"]);
		expect(h.jobs()[0]?.opts.env.WARDEN_APP_PATH).toBe("/c/A.app");
	});

	test("--app: the lease is reported as soon as it is held, before any install", async () => {
		const c = setup(["ios", "--count", "2", "--jobs", "a,b", "--app", "--", "x"]);
		const ui = scriptedUi();
		c.ui = ui;
		const h = harness();
		let asked = 0;
		h.deps.ensureApp = async (ctx, _owner, _platform, deviceId, opts) => {
			// the first device builds; the second waits on that build; both install once it is done
			if (asked++ === 0) {
				opts.onPhase?.({ phase: "building", platform: "ios", hash: "b1fee19abc" });
			} else opts.onPhase?.({ phase: "waiting" });
			await Bun.sleep(5);
			opts.onPhase?.({ phase: "installing" });
			ctx.err(`installing on ${deviceId}`);
			opts.onPhase?.({ phase: "ready" });
			return { success: true, data: { appPath: "/c/A.app", hash: "H", source: "cache", installed: true } };
		};
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		const leased = ui.events.findIndex((e) => /leased warden-iphone-17-\d, warden-iphone-17-\d/.test(e));
		const install = ui.events.findIndex((e) => e.includes("installing on"));
		expect(leased).toBeGreaterThan(-1);
		expect(leased).toBeLessThan(install);
		const building = ui.events.indexOf("spin: building the ios app (fingerprint b1fee19)…");
		const installing = ui.events.findIndex((e) => e.startsWith("spin: installing the app on"));
		expect(building).toBeGreaterThan(leased);
		expect(installing).toBeGreaterThan(building);
		expect(ui.events).not.toContain("spin: installing the app on 2 device(s)…");
	});

	test("--install-mode / --reset-keychain are passed to the ensure step; they need --app", async () => {
		const c = setup(["ios", "--jobs", "a", "--app", "--install-mode", "clean", "--reset-keychain", "--", "x"]);
		const h = harness();
		const seen: Array<string | undefined> = [];
		h.deps.ensureApp = async (_ctx, _owner, _platform, _deviceId, opts) => {
			seen.push(`${opts.installMode}/${opts.resetKeychain}`);
			return { success: true, data: { appPath: "/c/A.app", hash: "H", source: "cache", installed: true } };
		};
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(seen).toEqual(["clean/true"]);
		ctx?.cleanup();

		const bare = setup(["ios", "--jobs", "a", "--install-mode", "clean", "--", "x"]);
		expect(await createBatchCommand(harness().deps).run(bare)).toBe(1);
		expect(bare.stderr.join("\n")).toContain("--clean need --app");
	});

	test("deprecated --clean maps to installMode reinstall; --reset-keychain needs a mode", async () => {
		const c = setup(["ios", "--jobs", "a", "--app", "--clean", "--", "x"]);
		const h = harness();
		const seen: Array<string | undefined> = [];
		h.deps.ensureApp = async (_ctx, _owner, _platform, _deviceId, opts) => {
			seen.push(opts.installMode);
			return { success: true, data: { appPath: "/c/A.app", hash: "H", source: "cache", installed: true } };
		};
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(seen).toEqual(["reinstall"]);
		ctx?.cleanup();

		const bad = setup(["ios", "--jobs", "a", "--app", "--reset-keychain", "--", "x"]);
		expect(await createBatchCommand(harness().deps).run(bad)).toBe(1);
		expect(bad.stderr.join("\n")).toContain("--reset-keychain needs --install-mode");
	});

	test("--app exports WARDEN_APP_PATH / WARDEN_APP_HASH to serve as well as jobs", async () => {
		const c = setup(["ios", "--jobs", "a", "--app", "--serve", "s", "--", "x"]);
		const h = harness();
		h.deps.ensureApp = async () => ({
			success: true,
			data: { appPath: "/c/A.app", hash: "H", source: "cache", installed: true },
		});
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		for (const proc of [h.serve(), h.jobs()[0]]) {
			expect(proc?.opts.env).toMatchObject({ WARDEN_APP_PATH: "/c/A.app", WARDEN_APP_HASH: "H" });
		}
	});

	test("a failed device claim leaves no port lease (ports are leased first so Metro can start early)", async () => {
		const c = setup([
			"ios",
			"--count",
			"3",
			"--max",
			"2",
			"--no-wait",
			"--jobs",
			"a,b,c",
			"--port",
			"8091:1",
			"--",
			"x",
		]);
		const h = harness();
		expect(await createBatchCommand(h.deps).run(c)).toBe(5);
		expect(h.jobs()).toEqual([]);
		expect(c.db.listLeases()).toEqual([]);
	});

	test("{port} is the first leased port in the job argv, --serve and --serve-ready; --job-timeout is validated", async () => {
		const c = setup([
			"ios",
			"--jobs",
			"a",
			"--port",
			"3000:10",
			"--serve",
			"api --port {port}",
			"--serve-ready",
			"http://127.0.0.1:{port}/health",
			"--job-timeout",
			"90s",
			"--",
			"run",
			"{job}",
			"--api",
			"http://127.0.0.1:{port}",
		]);
		const h = harness();
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(h.serve()?.cmd).toEqual(["sh", "-c", "api --port 3000"]);
		// once before serve is spawned (a stale listener), once for the ready wait
		const health = { kind: "http", url: "http://127.0.0.1:3000/health" } as const;
		expect(h.probes).toEqual([health, health]);
		const job = h.jobs()[0];
		expect(job?.cmd).toEqual(["run", "a", "--api", "http://127.0.0.1:3000"]);
		expect(job?.opts.group).toBe(true);
		expect(h.timers.map((t) => [t.ms, t.cancelled])).toEqual([[90_000, true]]);
		c.argv = ["ios", "--jobs", "a", "--job-timeout", "soon", "--", "run"];
		expect(await createBatchCommand(harness().deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("--job-timeout");
	});

	test("without --job-timeout a job is not its own process group and no timer is armed", async () => {
		const c = setup(["ios", "--jobs", "a", "--", "run", "{job}"]);
		const h = harness();
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(h.jobs()[0]?.opts.group).toBeUndefined();
		expect(h.timers).toEqual([]);
	});

	test("--logs overrides the log dir", async () => {
		const c = setup(["ios", "--jobs", "Some Job", "--logs", "L", "--", "x"]);
		const h = harness();
		expect(await createBatchCommand(h.deps).run(c)).toBe(0);
		expect(h.jobs()[0]?.opts.log).toBe(join(c.cwd, "L", "0-0-some-job.log"));
	});

	describe("presets (warden.config.json batches)", () => {
		const salient = {
			project: "salient",
			platform: "ios",
			count: 5,
			max: 5,
			profile: "iphone-17",
			ports: ["8091:20"],
			app: true,
			retry: 1,
			env: { E2E_SESSION_FILE: "e2e-artifacts/batch/session.json" },
			serve: "bun scripts/e2e/run-ios.ts --session",
			serveReady: "file:e2e-artifacts/batch/session.json",
			serveTimeout: "20m",
			jobsFrom: { command: "bun scripts/e2e/select-specs.ts --list --offline" },
			cmd: ["bun", "scripts/e2e/run-ios.ts", "--attach", "{job}", "--device", "{udid}"],
		};

		function writeConfig(dir: string, config: unknown): void {
			writeFileSync(join(dir, JSON_CONFIG_FILE), JSON.stringify(config));
		}

		type ShCall = { cmd: string[]; opts?: ExecOptions };

		/** Answer `sh -c …` (the `{ command }` jobs source) with `result`; everything else goes to simctl. */
		function fakeSh(c: TestContext, result: Partial<ExecResult>): ShCall[] {
			const calls: ShCall[] = [];
			const base = c.exec;
			c.exec = async (cmd, opts) => {
				if (cmd[0] !== "sh") return base(cmd, opts);
				calls.push({ cmd: [...cmd], ...(opts ? { opts } : {}) });
				return { exitCode: 0, stdout: "", stderr: "", ...result };
			};
			return calls;
		}

		test("salient preset: project cwd, {command} jobs, preset env + app env in serve and jobs, label on every lease", async () => {
			const c = setup(["salient-e2e", "--count", "2"]);
			c.env = { ...c.env, E2E_SPECS: "qa-a,qa-b", E2E_CHANGED_FROM: "main" };
			const root = join(c.cwd, "apps/salient/app");
			mkdirSync(root, { recursive: true });
			writeConfig(c.cwd, {
				projects: [{ name: "salient", root: "apps/salient/app", bundleId: { ios: "nz.x.salient" } }],
				batches: { "salient-e2e": salient },
			});
			const sh = fakeSh(c, { stdout: "qa-a\n\nqa-b\n" });
			const h = harness({ exitCodes: { "qa-b": 1 } });
			const ensured: Array<string | undefined> = [];
			h.deps.ensureApp = async (_ctx, _owner, _platform, _id, opts) => {
				ensured.push(opts.project);
				return { success: true, data: { appPath: "/c/S.app", hash: "SH", source: "cache", installed: true } };
			};
			let labels: string[] = [];
			const spawn = h.deps.spawn;
			h.deps.spawn = (cmd, o) => {
				labels = c.db.listLeases().map((l) => `${l.resource.kind}:${l.label}`);
				return spawn(cmd, o);
			};
			expect(await createBatchCommand(h.deps).run(c)).toBe(1);
			expect(sh).toHaveLength(1);
			expect(sh[0]?.cmd).toEqual(["sh", "-c", "bun scripts/e2e/select-specs.ts --list --offline"]);
			expect(sh[0]?.opts?.cwd).toBe(root);
			expect(sh[0]?.opts?.env).toMatchObject({
				E2E_SESSION_FILE: "e2e-artifacts/batch/session.json",
				E2E_SPECS: "qa-a,qa-b",
				E2E_CHANGED_FROM: "main",
				HOME: c.env.HOME,
			});
			expect(ensured).toEqual([root, root]);
			expect(labels.sort()).toEqual(["device:salient-e2e", "device:salient-e2e", "port:salient-e2e"]);
			expect(h.probes[0]).toEqual({ kind: "file", path: join(root, "e2e-artifacts/batch/session.json") });
			const serve = h.serve();
			expect(serve?.cmd).toEqual(["sh", "-c", "bun scripts/e2e/run-ios.ts --session"]);
			expect(serve?.opts.cwd).toBe(root);
			const want = {
				E2E_SESSION_FILE: "e2e-artifacts/batch/session.json",
				WARDEN_APP_PATH: "/c/S.app",
				WARDEN_APP_HASH: "SH",
			};
			expect(serve?.opts.env).toMatchObject(want);
			expect(serve?.opts.env.WARDEN_PORT_0).toBeDefined();
			expect(serve?.opts.env.WARDEN_UDIDS?.split(",").sort()).toEqual(["U1", "U2"]);
			const jobs = h.jobs();
			expect(jobs.map((j) => j.opts.env.WARDEN_JOB).sort()).toEqual(["qa-a", "qa-b", "qa-b"]);
			for (const j of jobs) {
				expect(j.opts.cwd).toBe(root);
				expect(j.opts.env).toMatchObject(want);
			}
			const a = jobs.find((j) => j.opts.env.WARDEN_JOB === "qa-a");
			expect(a?.cmd).toEqual([
				"bun",
				"scripts/e2e/run-ios.ts",
				"--attach",
				"qa-a",
				"--device",
				a?.opts.env.WARDEN_UDID ?? "",
			]);
			expect(new Set(jobs.map((j) => j.opts.env.WARDEN_UDID)).size).toBe(2);
			expect(c.db.listLeases()).toEqual([]);
		});

		test("precedence: only flags actually passed override the preset; -- overrides cmd; CLI paths use the invoking cwd", async () => {
			const c = setup([]);
			const configDir = c.cwd;
			writeConfig(configDir, {
				batches: {
					p: {
						platform: "ios",
						count: 2,
						retry: 3,
						label: "from-preset",
						jobs: ["a", "b"],
						logs: "preset-logs",
						serve: "s",
						serveReady: "file:ready",
						cmd: ["preset", "{job}"],
					},
				},
			});
			// a checkout: the preset is found from a subdirectory up to its root
			expect(Bun.spawnSync(["git", "init", "-q", configDir]).exitCode).toBe(0);
			c.cwd = join(configDir, "sub");
			mkdirSync(c.cwd);
			c.argv = ["p", "--retry", "0", "--jobs", "bad", "--serve-ready", "file:cli-ready", "--", "cli", "{job}"];
			const h = harness({ exitCodes: { bad: 1 } });
			let labels: string[] = [];
			const spawn = h.deps.spawn;
			h.deps.spawn = (cmd, o) => {
				labels = c.db.listLeases().map((l) => `${l.label}`);
				return spawn(cmd, o);
			};
			expect(await createBatchCommand(h.deps).run(c)).toBe(1);
			expect(labels).toEqual(["from-preset"]);
			expect(h.jobs().map((j) => j.cmd)).toEqual([["cli", "bad"]]);
			expect(h.jobs()[0]?.opts.log).toBe(
				join(configDir, "preset-logs", `${h.jobs()[0]?.opts.env.WARDEN_WORKER}-0-bad.log`)
			);
			expect(h.jobs()[0]?.opts.cwd).toBe(configDir);
			expect(h.serve()?.opts.cwd).toBe(configDir);
			expect(h.probes[0]).toEqual({ kind: "file", path: join(c.cwd, "cli-ready") });
		});

		test("preset defaults (count, retry, cmd, label = name) survive commander's own defaults", async () => {
			const c = setup(["p"]);
			writeConfig(c.cwd, {
				batches: { p: { platform: "ios", count: 2, retry: 1, jobs: ["bad", "good"], cmd: ["x", "{job}"] } },
			});
			const h = harness({ exitCodes: { bad: 1 } });
			let labels: string[] = [];
			const spawn = h.deps.spawn;
			h.deps.spawn = (cmd, o) => {
				labels = c.db.listLeases().map((l) => `${l.label}`);
				return spawn(cmd, o);
			};
			expect(await createBatchCommand(h.deps).run(c)).toBe(1);
			expect(labels).toEqual(["p", "p"]);
			expect(h.jobs().filter((j) => j.cmd[1] === "bad")).toHaveLength(2);
			const summary = JSON.parse(
				h.files.get(join(c.env.WARDEN_HOME ?? "", "batches", "b1", "batch.json")) ?? "{}"
			) as BatchJson;
			expect(summary.devices).toHaveLength(2);
		});

		test("--jobs-from on the CLI replaces the preset's jobs source (stdin)", async () => {
			const c = setup(["p", "--jobs-from", "-"]);
			writeConfig(c.cwd, { batches: { p: { platform: "ios", jobsFrom: { command: "never" }, cmd: ["x"] } } });
			const sh = fakeSh(c, { stdout: "nope\n" });
			c.readStdin = async () => "s1\n";
			const h = harness();
			expect(await createBatchCommand(h.deps).run(c)).toBe(0);
			expect(sh).toEqual([]);
			expect(h.jobs().map((j) => j.opts.env.WARDEN_JOB)).toEqual(["s1"]);
		});

		test("{command} jobs source: nonzero exit or no output → exit 1 before anything is claimed", async () => {
			for (const [result, message] of [
				[{ exitCode: 3, stderr: "boom" }, "boom"],
				[{ stdout: "\n# only a comment\n" }, "no jobs"],
			] as const) {
				const c = setup(["p"]);
				writeConfig(c.cwd, { batches: { p: { platform: "ios", jobsFrom: { command: "list" }, cmd: ["x"] } } });
				fakeSh(c, result);
				const h = harness();
				expect(await createBatchCommand(h.deps).run(c)).toBe(1);
				expect(c.stderr.join("\n")).toContain(message);
				expect(h.spawned).toEqual([]);
				expect(c.db.listLeases()).toEqual([]);
				ctx?.cleanup();
			}
		});

		test("unknown preset or platform → clear error listing the presets; invalid config → its error", async () => {
			const c = setup(["nope", "--jobs", "a", "--", "x"]);
			writeConfig(c.cwd, {
				batches: { b: { platform: "ios", cmd: ["x"] }, a: { platform: "android", cmd: ["x"] } },
			});
			const h = harness();
			expect(await createBatchCommand(h.deps).run(c)).toBe(1);
			expect(c.stderr.join("\n")).toContain('unknown platform or preset "nope" (ios|android, presets: a, b)');
			expect(h.spawned).toEqual([]);
			ctx?.cleanup();

			const bare = setup(["nope", "--jobs", "a", "--", "x"]);
			expect(await createBatchCommand(harness().deps).run(bare)).toBe(1);
			expect(bare.stderr.join("\n")).toContain('unknown platform or preset "nope" (ios|android)');
			ctx?.cleanup();

			const broken = setup(["p", "--", "x"]);
			writeConfig(broken.cwd, { batches: { p: { platform: "ios" } } });
			expect(await createBatchCommand(harness().deps).run(broken)).toBe(1);
			expect(broken.stderr.join("\n")).toContain(`invalid ${JSON_CONFIG_FILE}: batches.p.cmd`);
		});

		test("the preset walk stops at the git toplevel of the command's git cache, one lookup, no bare rev-parse", async () => {
			const c = setup(["p", "--jobs", "a", "--", "x"]);
			const sub = join(c.cwd, "sub");
			mkdirSync(sub, { recursive: true });
			writeConfig(c.cwd, { batches: { p: { platform: "ios", cmd: ["x"] } } });
			const base = c.exec;
			const git: string[] = [];
			c.exec = async (cmd, opts) => {
				if (cmd[0] === "git") git.push(cmd.slice(1).join(" "));
				return base(cmd, opts);
			};
			c.cwd = sub;
			c.git.store(sub, { toplevel: sub, commonDir: join(sub, ".git"), branch: "main" });
			expect(await createBatchCommand(harness().deps).run(c)).toBe(1);
			expect(c.stderr.join("\n")).toContain('unknown platform or preset "p"');
			expect(git.filter((line) => line.startsWith("rev-parse"))).toEqual([]);
		});

		test("a cold cache asks git once, for the facts", async () => {
			const c = setup(["nope", "--jobs", "a", "--", "x"]);
			const base = c.exec;
			const git: string[] = [];
			c.exec = async (cmd, opts) => {
				if (cmd[0] === "git") git.push(cmd.slice(1).join(" "));
				return base(cmd, opts);
			};
			await createBatchCommand(harness().deps).run(c);
			expect(git.filter((line) => line.startsWith("rev-parse"))).toEqual([
				"rev-parse --show-toplevel --git-common-dir --symbolic-full-name HEAD",
			]);
		});

		test("fewer jobs than count → the claim is clamped to the job count", async () => {
			const c = setup(["p"]);
			writeConfig(c.cwd, {
				batches: { p: { platform: "ios", count: 5, max: 5, jobsFrom: { command: "list" }, cmd: ["x"] } },
			});
			fakeSh(c, { stdout: "only\n" });
			const h = harness();
			let leased = 0;
			const spawn = h.deps.spawn;
			h.deps.spawn = (cmd, o) => {
				leased = c.db.listLeases().filter((l) => l.resource.kind === "device").length;
				return spawn(cmd, o);
			};
			expect(await createBatchCommand(h.deps).run(c)).toBe(0);
			expect(leased).toBe(1);
			expect(c.stderr.join("\n")).toContain("1 job(s)");
		});

		test("app `installed` with nothing cached: WARDEN_APP_HASH set, WARDEN_APP_PATH unset", async () => {
			const c = setup(["p"]);
			writeConfig(c.cwd, {
				projects: [{ name: "s", root: ".", bundleId: { ios: "x" }, eas: { workflow: "w.yml", trigger: true } }],
				batches: {
					p: { project: "s", platform: "ios", label: "s-e2e", app: true, serve: "s", jobs: ["a"], cmd: ["x"] },
				},
			});
			const h = harness();
			h.deps.ensureApp = async () => ({
				success: true,
				data: { appPath: "", hash: "H", source: "installed", installed: true },
			});
			expect(await createBatchCommand(h.deps).run(c)).toBe(0);
			for (const proc of [h.serve(), h.jobs()[0]]) {
				expect(proc?.opts.env.WARDEN_APP_HASH).toBe("H");
				expect(proc?.opts.env.WARDEN_APP_PATH).toBeUndefined();
			}
		});

		test('preset app: { installMode: "reinstall" } reaches the ensure step', async () => {
			const c = setup(["p"]);
			writeConfig(c.cwd, {
				projects: [{ name: "s", root: ".", bundleId: { ios: "x" } }],
				batches: { p: { project: "s", platform: "ios", app: { installMode: "reinstall" }, jobs: ["a"], cmd: ["x"] } },
			});
			const h = harness();
			const seen: Array<string | undefined> = [];
			h.deps.ensureApp = async (_ctx, _owner, _platform, _deviceId, opts) => {
				seen.push(opts.installMode);
				return { success: true, data: { appPath: "/c/A.app", hash: "H", source: "cache", installed: true } };
			};
			expect(await createBatchCommand(h.deps).run(c)).toBe(0);
			expect(seen).toEqual(["reinstall"]);
		});

		test("app: Release build, native+js key (custom fingerprint command) and clean install all reach the real ensure path", async () => {
			const c = setup(["p"]);
			c.os = "darwin";
			const root = join(c.cwd, "app");
			mkdirSync(join(root, "src"), { recursive: true });
			writeFileSync(join(root, "src", "a.ts"), "export {}");
			writeConfig(c.cwd, {
				projects: [
					{
						name: "s",
						root: "app",
						bundleId: { ios: "nz.x" },
						fingerprint: { command: "fp {platform}", include: "native+js", jsInputs: ["src/**"] },
						build: { configuration: "Release", ios: "build-release" },
					},
				],
				batches: { p: { project: "s", platform: "ios", app: { installMode: "reinstall" }, jobs: ["a"], cmd: ["x"] } },
			});
			const native = "abc123def456";
			const calls: string[] = [];
			c.exec = releaseExec(c.exec, root, native, calls);
			const h = harness();
			expect(await createBatchCommand(h.deps).run(c)).toBe(0);
			const order = calls.map((l) => l.split(" ").slice(0, 3).join(" "));
			expect(order).toContain("sh -c build-release");
			expect(order.indexOf("xcrun simctl uninstall")).toBeGreaterThanOrEqual(0);
			expect(order.indexOf("xcrun simctl uninstall")).toBeLessThan(order.indexOf("xcrun simctl install"));
			const hash = h.jobs()[0]?.opts.env.WARDEN_APP_HASH;
			expect(hash).toMatch(/^[0-9a-f]{40}$/);
			expect(hash).not.toBe(native);
			expect(h.jobs()[0]?.opts.env.WARDEN_APP_PATH).toContain("S.app");
		});

		test("app on several devices: the project is fingerprinted once, then installed on each", async () => {
			const c = setup(["p"]);
			c.os = "darwin";
			const root = join(c.cwd, "app");
			mkdirSync(join(root, "src"), { recursive: true });
			writeFileSync(join(root, "src", "a.ts"), "export {}");
			writeConfig(c.cwd, {
				projects: [
					{
						name: "s",
						root: "app",
						bundleId: { ios: "nz.x" },
						fingerprint: { command: "fp {platform}" },
						build: { ios: "build-release", configuration: "Release" },
					},
				],
				batches: {
					p: {
						project: "s",
						platform: "ios",
						count: 2,
						app: { installMode: "reinstall" },
						jobs: ["a", "b"],
						cmd: ["x"],
					},
				},
			});
			const fingerprints: string[] = [];
			const installs: string[] = [];
			const release = releaseExec(c.exec, root, "abc123def456", installs);
			c.exec = async (cmd, opts) => {
				if (cmd.join(" ") === "sh -c fp ios") fingerprints.push(cmd.join(" "));
				return release(cmd, opts);
			};
			const h = harness();
			expect(await createBatchCommand(h.deps).run(c)).toBe(0);
			// once for the run (not once per device), plus the one local build's check under the checkout lock and its post-build check
			expect(fingerprints).toHaveLength(3);
			expect(
				installs
					.filter((line) => line.startsWith("xcrun simctl install"))
					.map((line) => line.split(" ")[3])
					.sort()
			).toEqual(["U1", "U2"]);
		});

		test("preset without jobs needs --jobs/--jobs-from; a platform operand ignores the config", async () => {
			const c = setup(["p"]);
			writeConfig(c.cwd, { batches: { p: { platform: "ios", cmd: ["x"] } } });
			expect(await createBatchCommand(harness().deps).run(c)).toBe(1);
			expect(c.stderr.join("\n")).toContain("--jobs");
			ctx?.cleanup();

			const plain = setup(["ios", "--jobs", "a", "--", "x"]);
			writeConfig(plain.cwd, { batches: { p: { platform: "ios" } } });
			expect(await createBatchCommand(harness().deps).run(plain)).toBe(0);
		});
	});
});

describe("warden batch auto-gc (12-2)", () => {
	test("auto-gc is considered only after claimAll has leased the devices", async () => {
		const c = setup(["ios", "--count", "2", "--jobs", "a,b", "--", "run", "{job}"]);
		const order = autoGcOrder(c.exec, () => c.db);
		c.exec = order.exec;
		c.env = allowAutoGc(c.env);
		expect(await createBatchCommand(harness().deps).run(c)).toBe(0);
		expect(order.gcBeforeClaim()).toBe(false);
		expect(autoGcConsidered(c.db)).toBe(true);
	});
});

describe("openOnDevices", () => {
	const plan = { projectRoot: "/p", env: {}, prewarm: false, readyTimeoutMs: 1, launchArgs: [] };
	const metro = { port: 8081, url: "http://127.0.0.1:8081" };

	test("Android: a device whose port cannot be reversed after a retry is returned, to be dropped (12-7)", async () => {
		const calls: string[][] = [];
		const exec: Exec = async (cmd) => {
			calls.push([...cmd]);
			const bad = cmd[2] === "emulator-5556" && cmd[3] === "reverse";
			return { exitCode: bad ? 1 : 0, stdout: "", stderr: bad ? "error: device offline" : "" };
		};
		ctx = testContext([], { exec });
		const devices = [{ udid: "emulator-5554" }, { udid: "emulator-5556" }];
		const unreachable = await openOnDevices(ctx, "e2e", "android", plan, metro, devices);
		expect(unreachable.map((u) => u.udid)).toEqual(["emulator-5556"]);
		expect(unreachable[0]?.error).toContain("device offline");
		expect(calls.filter((c) => c[2] === "emulator-5556").map((c) => c[3])).toEqual([
			"reverse",
			"wait-for-device",
			"reverse",
		]);
		expect(calls.filter((c) => c[2] === "emulator-5554").map((c) => c[3])).toEqual(["reverse"]);
	});

	test("iOS: a failed launch only warns; no device is dropped", async () => {
		ctx = testContext([], { exec: async () => ({ exitCode: 143, stdout: "", stderr: "" }) });
		const unreachable = await openOnDevices(ctx, "e2e", "ios", { ...plan, bundleId: "com.x" }, metro, [{ udid: "U1" }]);
		expect(unreachable).toEqual([]);
		expect(ctx.stderr.join("\n")).toContain("simctl launch");
	});
});

describe("startRecordings", () => {
	test("a device the headless hide lost gets no recorder and no video entry (batch-pipeline-S2)", async () => {
		const h = harness();
		const devices = [0, 1, 2].map((worker): { worker: number; udid: string; name: string; video?: string } => ({
			worker,
			udid: `U${worker}`,
			name: `sim-${worker}`,
		}));
		const out = await startRecordings(h.deps, "/rec", devices, ["U1"]);
		expect(out.success).toBe(true);
		expect(h.events).toEqual(["record:U0:/rec/dev-0.mp4", "record:U2:/rec/dev-2.mp4"]);
		expect(devices.map((d) => d.video)).toEqual(["dev-0.mp4", undefined, "dev-2.mp4"]);
	});
});

describe("socketEnv", () => {
	const IPHONE = "00008140-000A0B0C0D0E0F10";
	test("a simulator's helper is WARDEN_SIMD_SOCKET; a physical iPhone's runner host is WARDEN_IOS_RUNNER_SOCKET", () => {
		expect(socketEnv("6A1F5C2E-0000-4000-8000-000000000001", "/s/sim.sock")).toEqual({
			WARDEN_SIMD_SOCKET: "/s/sim.sock",
		});
		expect(socketEnv(IPHONE, "/s/ios-runner/p.sock")).toEqual({ WARDEN_IOS_RUNNER_SOCKET: "/s/ios-runner/p.sock" });
		expect(socketEnv(IPHONE, undefined)).toEqual({});
	});
});
