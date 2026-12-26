import { formatDuration } from "@delacour/warden-core/duration";
import { type AsyncResult, err, ok } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import type { HostLease } from "./claim";

/**
 * How long a claim waits for a host's simulator to answer its first read. A simulator a hosted 3-vCPU runner has just
 * created answered after 43 to 156 s; one that is already up answers in a few.
 */
export const HOST_READY_BUDGET_MS = 240_000;
const FIRST_RETRY_WAIT_MS = 2_000;
const RETRY_WAIT_MS = 5_000;
/** the host's lease lasts 90 s (`remoteTtl`): renewed this often while a wait runs */
const BEAT_EVERY_MS = 30_000;
/** A wait that ends this long after the host's lease was last renewed renews it once more. */
const FINAL_BEAT_AFTER_MS = 15_000;
/** one read: the helper's own query gives up after 10 s, the ssh connection and the helper's start come on top */
const READ_TIMEOUT_MS = 45_000;
/** A driver that is refused this many times in a row is given up on: that is not a simulator still starting. */
const UNREACHABLE_TRIES = 5;
/**
 * A connection that fails within this is a refusal (no such lease on the host, another protocol, ssh refused). One
 * that fails later ran into a timeout, as on a host still starting the simulator's helper: that one is waited for.
 */
const REFUSAL_WITHIN_MS = 10_000;

/** `WARDEN_HOST_WARM=0`: a claim on a host hands its device back as soon as the host says it booted. */
export function hostWarmAllowed(env: Record<string, string | undefined>): boolean {
	return env.WARDEN_HOST_WARM !== "0";
}

/** One connection to a host device's driver, as the wait uses it. */
export type ReadyProbe = {
	/** one UI snapshot of the device, taken on the host */
	snapshot: () => AsyncResult<unknown, string>;
	close: () => Promise<void>;
};

export type HostReadyDeps = {
	/** open the device's driver on its host (default: `connectHostDriver`) */
	connect?: (ctx: CommandContext, lease: HostLease) => AsyncResult<ReadyProbe, string>;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** renew the host's leases (default: `heartbeatHostLeases`) */
	beat?: (ctx: CommandContext, leases: readonly HostLease[]) => Promise<unknown>;
	budgetMs?: number;
};

export type HostReadyOptions = {
	/** a line for the terminal while a device is waited for */
	onWait?: (line: string) => void;
	/** an interrupted run: stop waiting */
	signal?: AbortSignal;
};

/** What became of one device's wait; `ms` since the wait began, `tries` reads made. */
export type HostReadiness =
	| { kind: "ready"; ms: number; tries: number }
	| { kind: "not-ready"; ms: number; tries: number; error: string }
	| { kind: "interrupted" };

const connectDriver: NonNullable<HostReadyDeps["connect"]> = async (ctx, lease) => {
	const { connectHostDriver } = await import("./driver");
	const driver = await connectHostDriver(ctx, lease, { requestTimeoutMs: READ_TIMEOUT_MS });
	if (!driver.success) return err(driver.error.message);
	return ok({
		snapshot: async () => {
			const shot = await driver.data.snapshot({ interactiveOnly: true });
			return shot.success ? ok(undefined) : err(`${shot.error.code}: ${shot.error.message}`);
		},
		close: () => driver.data.close(),
	});
};

const beatHost: NonNullable<HostReadyDeps["beat"]> = async (ctx, leases) =>
	(await import("./claim")).heartbeatHostLeases(ctx, leases);

function realSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Resolves when `signal` aborts (at once when it already has); `off` drops the listener. */
function onceAborted(signal: AbortSignal | undefined): { aborted: Promise<void>; off: () => void } {
	if (signal === undefined) return { aborted: new Promise<void>(() => {}), off: () => {} };
	let listener = (): void => {};
	const aborted = new Promise<void>((resolve) => {
		listener = resolve;
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", listener, { once: true });
	});
	return { aborted, off: () => signal.removeEventListener("abort", listener) };
}

/**
 * What one read came to. `silent`: the device did not answer, or its driver was slow to fail, which is what a
 * simulator still starting looks like. `unreachable`: the host refused the driver outright (no such lease there, ssh
 * refused, another protocol), which waiting does not cure.
 */
type Read =
	| { kind: "answered" }
	| { kind: "silent"; error: string }
	| { kind: "unreachable"; error: string }
	| { kind: "interrupted" };

type Failed = Extract<Read, { kind: "silent" | "unreachable" }>;

/** Open the driver, read once, close. Never throws. */
async function connectAndRead(
	ctx: CommandContext,
	lease: HostLease,
	connect: NonNullable<HostReadyDeps["connect"]>,
	aborted: Promise<void>
): Promise<Read> {
	const asked = ctx.now();
	const probe = await connect(ctx, lease).catch((error: unknown) => err(message(error)));
	if (!probe.success) {
		const refused = ctx.now() - asked < REFUSAL_WITHIN_MS;
		return { kind: refused ? "unreachable" : "silent", error: probe.error };
	}
	try {
		const shot = await Promise.race([probe.data.snapshot(), aborted.then(() => undefined)]);
		if (shot === undefined) return { kind: "interrupted" };
		return shot.success ? { kind: "answered" } : { kind: "silent", error: shot.error };
	} catch (error) {
		return { kind: "silent", error: message(error) };
	} finally {
		await probe.data.close().catch(() => {});
	}
}

/**
 * One read over a connection of its own. An interrupt ends it without waiting for the host: the ssh connection can
 * take 30 s to come up and a read of a simulator that is not up yet 45 s. A connection that opens after the interrupt
 * closes itself.
 */
async function readOnce(
	ctx: CommandContext,
	lease: HostLease,
	connect: NonNullable<HostReadyDeps["connect"]>,
	signal: AbortSignal | undefined
): Promise<Read> {
	const stop = onceAborted(signal);
	try {
		return await Promise.race([
			connectAndRead(ctx, lease, connect, stop.aborted),
			stop.aborted.then((): Read => ({ kind: "interrupted" })),
		]);
	} finally {
		stop.off();
	}
}

const seconds = (ms: number): string => `${Math.round(ms / 1000)} s`;

/** One device's wait in progress. */
type Wait = {
	ctx: CommandContext;
	lease: HostLease;
	opts: HostReadyOptions;
	sleep: NonNullable<HostReadyDeps["sleep"]>;
	beat: NonNullable<HostReadyDeps["beat"]>;
	budget: number;
	started: number;
	lastBeat: number;
	/** the terminal was told this device is being waited for */
	said: boolean;
	/** reads in a row whose driver could not be opened */
	unreachable: number;
};

/**
 * End the wait: both leases are renewed (the host's only when its last renewal is not recent: the detached keepalive
 * the caller started before the wait renews it on its own schedule). `failed` is the last read when the device never
 * answered.
 */
async function finish(w: Wait, ms: number, tries: number, failed: Failed | undefined): Promise<HostReadiness> {
	if (w.ctx.now() - w.lastBeat >= FINAL_BEAT_AFTER_MS) await w.beat(w.ctx, [w.lease]).catch(() => {});
	w.ctx.store().heartbeat([w.lease.id], w.ctx.now());
	const name = w.lease.resource.name;
	if (failed === undefined) {
		if (w.said) w.opts.onWait?.(`${name}: ready after ${seconds(ms)}`);
		return { kind: "ready", ms, tries };
	}
	w.opts.onWait?.(
		failed.kind === "unreachable"
			? `${name}: its driver on the host cannot be reached (${failed.error}); not waiting for it, and the first app launch on it may not stay up`
			: `${name}: still not answering after ${seconds(ms)}; the first app launch on it may not stay up (${failed.error})`
	);
	return { kind: "not-ready", ms, tries, error: failed.error };
}

/** Sleep `wait` before the next read, renewing both leases when that is due; false when the run was interrupted. */
async function pause(w: Wait, wait: number, error: string): Promise<boolean> {
	if (!w.said) {
		w.said = true;
		w.opts.onWait?.(
			`${w.lease.resource.name}: not answering yet (${error}); a simulator that has just booted can take a few minutes, waiting up to ${formatDuration(w.budget)}`
		);
	}
	await w.sleep(wait, w.opts.signal);
	if (w.opts.signal?.aborted) return false;
	if (w.ctx.now() - w.lastBeat < BEAT_EVERY_MS) return true;
	w.lastBeat = w.ctx.now();
	await w.beat(w.ctx, [w.lease]).catch(() => {});
	w.ctx.store().heartbeat([w.lease.id], w.ctx.now());
	return true;
}

/** Whether a failed read ends the wait: the budget is spent, or the driver stayed unreachable. */
function givesUp(w: Wait, failed: Failed, ms: number, wait: number): boolean {
	w.unreachable = failed.kind === "unreachable" ? w.unreachable + 1 : 0;
	return w.unreachable >= UNREACHABLE_TRIES || ms + wait > w.budget;
}

function startWait(ctx: CommandContext, lease: HostLease, opts: HostReadyOptions, deps: HostReadyDeps): Wait {
	const started = ctx.now();
	return {
		ctx,
		lease,
		opts,
		sleep: deps.sleep ?? realSleep,
		beat: deps.beat ?? beatHost,
		budget: deps.budgetMs ?? HOST_READY_BUDGET_MS,
		started,
		lastBeat: started,
		said: false,
		unreachable: 0,
	};
}

async function awaitOne(
	ctx: CommandContext,
	lease: HostLease,
	opts: HostReadyOptions,
	deps: HostReadyDeps
): Promise<HostReadiness> {
	const connect = deps.connect ?? connectDriver;
	const w = startWait(ctx, lease, opts, deps);
	for (let tries = 1; !opts.signal?.aborted; tries++) {
		const read = await readOnce(ctx, lease, connect, opts.signal);
		if (read.kind === "interrupted" || opts.signal?.aborted) break;
		const ms = ctx.now() - w.started;
		if (read.kind === "answered") return finish(w, ms, tries, undefined);
		const wait = tries === 1 ? FIRST_RETRY_WAIT_MS : RETRY_WAIT_MS;
		if (givesUp(w, read, ms, wait)) return finish(w, ms, tries, read);
		if (!(await pause(w, wait, read.error))) break;
	}
	return { kind: "interrupted" };
}

/**
 * Wait until each iOS device answers one UI snapshot through its host's driver, side by side. A simulator the host has
 * just created is booted before its accessibility service answers, and an app launched in that gap does not stay up;
 * a device that answers a read has passed it. Android devices are not waited for. The host's lease is renewed while
 * the wait runs and the local one when it ends, so a slow device costs neither. Never throws; a device that stays
 * silent for the whole budget, or whose driver cannot be opened at all, is `not-ready`, which is a warning for the caller, not a failed claim.
 */
export async function awaitHostDevices(
	ctx: CommandContext,
	leases: readonly HostLease[],
	opts: HostReadyOptions = {},
	deps: HostReadyDeps = {}
): Promise<Map<string, HostReadiness>> {
	const phones = leases.filter((l) => l.resource.platform === "ios");
	const waited = await Promise.all(phones.map((l) => awaitOne(ctx, l, opts, deps)));
	return new Map(phones.map((l, i) => [l.id, waited[i] ?? { kind: "interrupted" }]));
}
