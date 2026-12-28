import { join } from "node:path";
import type { OwnerView } from "@delacour/warden-core/owner-view";
import type { Capturer } from "@delacour/warden-perf/shared/session.schema";
import { ok, type Result } from "@delacour/warden-types/result";
import type { UiError } from "../agent-ui/output";
import { leaseWatch } from "../commands/driver-serve";
import type { CommandContext } from "../context";
import { errorMessage } from "../hooks/json";
import { untilCap } from "./auto-stop";
import { settleBrokerResumes } from "./broker-resume";
import { COLLECT_METRICS_INTERVAL_MS, createMetricsTicker } from "./collect-metrics";
import type { PerfTarget } from "./device";
import { androidFrameRate } from "./frames";
import { connectJs } from "./js";
import { defaultJsDeps, JS_DIR, type JsDeps, runJsCapture } from "./js-capture";
import { defaultLogDeps, type LogDeps, runLogCapture } from "./logs";
import { SAMPLES_FILE } from "./metrics-out";
import { sessionDir } from "./paths";
import { type PerfPlan, readPlan } from "./plan";
import { reactOwner, startReactCapture, stopReactCapture, viewReactError } from "./react-capture";
import type { PerfDeps } from "./run";
import { readSession, updateSession } from "./session";

/** How long JS / React wait for the app's Metro target: a relaunched app needs time to boot and register. */
const RELAUNCH_TARGET_WAIT_MS = 60_000;
const ATTACHED_TARGET_WAIT_MS = 8_000;
const TARGET_POLL_MS = 1_000;
const CONNECT_TIMEOUT_MS = 5_000;

/** What the collector reaches the outside world through; tests inject fakes. */
export type CollectorDeps = {
	js: JsDeps;
	logs: LogDeps;
	/** abort-aware sleep */
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	/**
	 * run the stop path (`perf stop`'s own, minus waiting for a collector) after the session hit its cap
	 * (`max-duration`) or the lease it was started on ended (`device-released`)
	 */
	finalize?: (id: string, reason: "max-duration" | "device-released") => Promise<unknown>;
	log: (line: string) => void;
};

export const defaultCollectorDeps = (log: (line: string) => void): CollectorDeps => ({
	js: defaultJsDeps,
	logs: defaultLogDeps,
	sleep: defaultJsDeps.sleep,
	log,
});

type Sink = (kind: Capturer["kind"], patch: Partial<Omit<Capturer, "kind">>) => void;

function capturerSink(ctx: CommandContext, id: string): Sink {
	return (kind, patch) => {
		updateSession(ctx, id, (s) => {
			const prior = s.capturers.find((c) => c.kind === kind);
			const next: Capturer = {
				kind,
				startedAtIso: prior?.startedAtIso ?? new Date(ctx.now()).toISOString(),
				state: "running",
				...(prior ?? {}),
				...patch,
			};
			return { ...s, capturers: [...s.capturers.filter((c) => c.kind !== kind), next] };
		});
	};
}

type Env = {
	ctx: CommandContext;
	perfDeps: PerfDeps;
	deps: CollectorDeps;
	id: string;
	plan: PerfPlan;
	target: PerfTarget;
	startMs: number;
	maxDurationMs: number;
	signal: AbortSignal;
	/** whether the lease the session was started on is still held (always, with none); a no also aborts `signal` */
	held: () => boolean;
	set: Sink;
	dir: string;
};

async function metricsTask(e: Env): Promise<void> {
	const { ctx, plan, target } = e;
	const fps =
		target.platform === "android" ? async () => (await androidFrameRate(ctx, target.udid, plan.app))?.fps : undefined;
	const ticker = await createMetricsTicker(ctx, {
		target: { udid: target.udid, platform: target.platform, app: plan.app },
		sessionDir: e.dir,
		startMs: e.startMs,
		...(fps === undefined ? {} : { fps }),
	});
	if (!ticker.success) {
		e.deps.log(`metrics: ${ticker.error.message}`);
		e.set("metrics", { state: "failed" });
		return;
	}
	e.set("metrics", { state: "running", out: join(e.dir, SAMPLES_FILE) });
	while (!e.signal.aborted && e.held()) {
		await ticker.data.tick();
		await e.deps.sleep(COLLECT_METRICS_INTERVAL_MS, e.signal);
	}
	e.set("metrics", { state: "stopped" });
}

async function logsTask(e: Env): Promise<void> {
	if (!e.held()) return;
	const out = join(e.dir, "logs", "device.log");
	e.set("logs", { state: "running", out });
	const done = await runLogCapture(
		e.ctx,
		{ udid: e.target.udid, platform: e.target.platform },
		{ id: e.plan.app },
		out,
		e.signal,
		e.deps.logs,
		e.held
	);
	if (!done.success) e.deps.log(`logs: ${done.error.message}`);
	e.set("logs", { state: done.success ? "stopped" : "failed" });
}

/** Attach to the app's Hermes runtime, polling until its target shows (a relaunched app registers late). */
async function attach(e: Env) {
	const waitMs = e.plan.relaunch ? RELAUNCH_TARGET_WAIT_MS : ATTACHED_TARGET_WAIT_MS;
	const deadline = e.ctx.now() + waitMs;
	for (;;) {
		const conn = await connectJs(
			e.ctx,
			e.perfDeps,
			e.deps.js,
			e.target,
			{ app: e.plan.app, ...(e.plan.metroUrl === undefined ? {} : { metro: e.plan.metroUrl }) },
			CONNECT_TIMEOUT_MS
		);
		if (conn.success || e.signal.aborted || e.ctx.now() >= deadline) return conn;
		await e.deps.sleep(TARGET_POLL_MS, e.signal);
	}
}

/**
 * The collector's log is a file in the session's directory, which is sent to whoever holds the device later: it names
 * no owner, wherever the session was started.
 */
const logView = (e: Env): OwnerView => ({ kind: "remote", salts: e.ctx.store() });

type Cdp = Parameters<typeof startReactCapture>[0];

/** Start the React profile over `cdp`; returns the host wall clock when it began, or undefined when it failed. */
async function startReact(
	e: Env,
	cdp: Cdp,
	owner: Awaited<ReturnType<typeof reactOwner>>
): Promise<number | undefined> {
	const started = await startReactCapture(cdp, { owner });
	if (!started.success) {
		e.deps.log(`react: ${viewReactError(started.error, logView(e)).message}`);
		e.set("react", { state: "failed" });
		return undefined;
	}
	e.set("react", { state: "running", out: join(e.dir, "react") });
	return e.ctx.now();
}

/** Run the Hermes CPU capture for `durationMs` and record its final state. */
async function runJs(e: Env, cdp: Cdp, metro: string | undefined, jsDir: string, durationMs: number): Promise<void> {
	const captured = await runJsCapture(cdp, {
		dir: jsDir,
		metroUrl: metro,
		fetchMap: e.deps.js.fetchMap,
		projectRoot: e.plan.cwd,
		durationMs,
		sleep: e.deps.js.sleep,
		now: e.ctx.now,
		signal: e.signal,
		onStarted: () => e.set("js", { state: "running", out: jsDir }),
	});
	if (!captured.success) e.deps.log(`js: ${captured.error.message}`);
	e.set("js", { state: captured.success ? "stopped" : "failed" });
}

/** Stop the React profile started at `hostWallMs` and record its final state. */
async function stopReact(
	e: Env,
	cdp: Cdp,
	owner: Awaited<ReturnType<typeof reactOwner>>,
	jsDir: string,
	hostWallMs: number
): Promise<void> {
	const stopped = await stopReactCapture(cdp, {
		dir: join(e.dir, "react"),
		jsDir,
		cwd: e.plan.cwd,
		sessionId: e.id,
		owner,
		hostWallMs,
	});
	if (!stopped.success) e.deps.log(`react: ${viewReactError(stopped.error, logView(e)).message}`);
	e.set("react", { state: stopped.success ? "stopped" : "failed" });
}

async function cdpTask(e: Env): Promise<void> {
	const { plan } = e;
	const kinds = [...(plan.js ? (["js"] as const) : []), ...(plan.react ? (["react"] as const) : [])];
	if (kinds.length === 0) return;
	const conn = await attach(e);
	if (!conn.success) {
		e.deps.log(`devtools: ${conn.error.message}`);
		for (const kind of kinds) e.set(kind, { state: "failed" });
		return;
	}
	const { session: cdp, metro } = conn.data;
	const jsDir = join(e.dir, JS_DIR);
	const owner = await reactOwner(e.ctx);
	const remaining = () => Math.max(1, e.startMs + e.maxDurationMs - e.ctx.now());
	try {
		const reactHostMs = plan.react ? await startReact(e, cdp, owner) : undefined;
		if (plan.js) await runJs(e, cdp, metro, jsDir, remaining());
		else await e.deps.sleep(remaining(), e.signal);
		if (reactHostMs !== undefined) await stopReact(e, cdp, owner, jsDir, reactHostMs);
	} finally {
		cdp.close();
		await settleBrokerResumes();
	}
}

async function guarded(name: string, e: Env, work: (e: Env) => Promise<void>): Promise<void> {
	try {
		await work(e);
	} catch (error) {
		e.deps.log(`${name}: ${errorMessage(error)}`);
		if (name === "devtools") {
			if (e.plan.js) e.set("js", { state: "failed" });
			if (e.plan.react) e.set("react", { state: "failed" });
		} else if (name === "metrics" || name === "logs") e.set(name, { state: "failed" });
	}
}

/** `lease-lost` = the lease a host caller started the session on was released, expired or replaced. */
export type CollectOutcome = "capped" | "ended" | "missing" | "aborted" | "lease-lost";

/**
 * The detached `perf-collect --session <id>` body: host the session's long-lived captures (metrics every second, logs,
 * the Hermes CPU profile and React profile over one inspector socket) until the session's cap, a stop (`signal`)
 * or the session ending. Each capture flushes its files on the way out. When the cap ended it, run the same stop path
 * as `perf stop` (`deps.finalize`) so the report still lands. A session a host caller started (`plan.heldLeaseId`)
 * also ends once that lease is gone, asked before every sample and log line and each second: the device may be
 * somebody else's from then on.
 */
export async function runSessionCollector(
	ctx: CommandContext,
	perfDeps: PerfDeps,
	deps: CollectorDeps,
	id: string,
	external: AbortSignal
): Promise<Result<CollectOutcome, UiError>> {
	const session = readSession(ctx, id);
	const plan = readPlan(ctx, id);
	if (session === undefined || plan === undefined) return ok("missing");
	const inner = new AbortController();
	const forward = () => inner.abort();
	external.addEventListener("abort", forward, { once: true });
	if (external.aborted) inner.abort();
	const set = capturerSink(ctx, id);
	// the lease's id names one owner's hold: whoever claims the device next gets another
	const lease = plan.heldLeaseId === undefined ? undefined : leaseWatch(ctx, plan.heldLeaseId, { anyOwner: true });
	const held = (): boolean => {
		if (lease === undefined || lease.held()) return true;
		inner.abort();
		return false;
	};
	const target: PerfTarget = {
		udid: session.device.udid,
		platform: session.device.platform,
		...(session.device.name === undefined ? {} : { name: session.device.name }),
		ownedByCaller: false,
		source: "flag",
		mode: "observe",
	};
	const env: Env = {
		ctx,
		perfDeps,
		deps,
		id,
		plan,
		target,
		startMs: session.startedAt.wallMs,
		maxDurationMs: session.maxDurationMs,
		signal: inner.signal,
		held,
		set,
		dir: sessionDir(ctx, id),
	};
	const tasks: Array<Promise<void>> = [];
	if (plan.metrics) tasks.push(guarded("metrics", env, metricsTask));
	if (plan.logs) tasks.push(guarded("logs", env, logsTask));
	if (plan.js || plan.react) tasks.push(guarded("devtools", env, cdpTask));
	const waited = await untilCap(ctx, id, {
		sleep: async (ms) => {
			if (held()) await deps.sleep(ms, inner.signal);
		},
		signal: inner.signal,
	});
	const outcome: CollectOutcome =
		waited === "aborted" && !external.aborted && lease?.lost() !== undefined ? "lease-lost" : waited;
	inner.abort();
	await Promise.allSettled(tasks);
	external.removeEventListener("abort", forward);
	if (outcome === "capped") await deps.finalize?.(id, "max-duration");
	if (outcome === "lease-lost") await deps.finalize?.(id, "device-released");
	return ok(outcome);
}
