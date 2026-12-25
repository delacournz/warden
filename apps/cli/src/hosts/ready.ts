import { formatDuration } from "@delacour/warden-core/duration";
import { type AsyncResult, err, ok } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import type { HostLease } from "./claim";

/**
 * How long a claim waits for a host's simulator to answer its first read. A simulator a hosted 3-vCPU runner has just
 * created answered after 60 to 140 s; one that is already up answers in a few.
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

const INTERRUPTED_READ = "interrupted";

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
 * One read over a connection of its own: undefined when the device answered, else why not. Never throws. An
 * interrupt ends it without waiting for the device: a read of a simulator that is not up yet can take 45 s.
 */
async function readOnce(
	ctx: CommandContext,
	lease: HostLease,
	connect: NonNullable<HostReadyDeps["connect"]>,
	signal: AbortSignal | undefined
): Promise<string | undefined> {
	const stop = onceAborted(signal);
	try {
		const probe = await connect(ctx, lease);
		if (!probe.success) return probe.error;
		try {
			const shot = await Promise.race([probe.data.snapshot(), stop.aborted.then(() => err(INTERRUPTED_READ))]);
			return shot.success ? undefined : shot.error;
		} finally {
			await probe.data.close().catch(() => {});
		}
	} catch (error) {
		return message(error);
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
};

/**
 * End the wait: both leases are renewed (the host's only when its last renewal is not recent: the caller's keepalive
 * starts after this returns), and `error` (the last read's) decides ready or not.
 */
async function finish(w: Wait, ms: number, tries: number, error: string | undefined): Promise<HostReadiness> {
	if (w.ctx.now() - w.lastBeat >= FINAL_BEAT_AFTER_MS) await w.beat(w.ctx, [w.lease]).catch(() => {});
	w.ctx.store().heartbeat([w.lease.id], w.ctx.now());
	const name = w.lease.resource.name;
	if (error === undefined) {
		if (w.said) w.opts.onWait?.(`${name}: ready after ${seconds(ms)}`);
		return { kind: "ready", ms, tries };
	}
	w.opts.onWait?.(
		`${name}: still not answering after ${seconds(ms)}; the first app launch on it may not stay up (${error})`
	);
	return { kind: "not-ready", ms, tries, error };
}

/** Sleep `wait` before the next read, renewing both leases when that is due; false when the run was interrupted. */
async function pause(w: Wait, wait: number): Promise<boolean> {
	if (!w.said) {
		w.said = true;
		w.opts.onWait?.(
			`${w.lease.resource.name}: not answering yet (a simulator that has just booted can take a minute or two); waiting up to ${formatDuration(w.budget)}`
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

async function awaitOne(
	ctx: CommandContext,
	lease: HostLease,
	opts: HostReadyOptions,
	deps: HostReadyDeps
): Promise<HostReadiness> {
	const connect = deps.connect ?? connectDriver;
	const started = ctx.now();
	const w: Wait = {
		ctx,
		lease,
		opts,
		sleep: deps.sleep ?? realSleep,
		beat: deps.beat ?? beatHost,
		budget: deps.budgetMs ?? HOST_READY_BUDGET_MS,
		started,
		lastBeat: started,
		said: false,
	};
	for (let tries = 1; !opts.signal?.aborted; tries++) {
		const error = await readOnce(ctx, lease, connect, opts.signal);
		if (opts.signal?.aborted) break;
		const ms = ctx.now() - started;
		const wait = tries === 1 ? FIRST_RETRY_WAIT_MS : RETRY_WAIT_MS;
		if (error === undefined || ms + wait > w.budget) return finish(w, ms, tries, error);
		if (!(await pause(w, wait))) break;
	}
	return { kind: "interrupted" };
}

/**
 * Wait until each iOS device answers one UI snapshot through its host's driver, side by side. A simulator the host has
 * just created is booted before its accessibility service answers, and an app launched in that gap does not stay up;
 * a device that answers a read has passed it. Android devices are not waited for. The host's lease is renewed while
 * the wait runs and the local one when it ends, so a slow device costs neither. Never throws; a device that stays
 * silent for the whole budget is `not-ready`, which is a warning for the caller, not a failed claim.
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
