import type { Command as Commander } from "@commander-js/extra-typings";
import { parseDuration } from "@delacour/warden-perf/metrics/duration";
import { HARD_MAX_DURATION_MS } from "@delacour/warden-perf/shared/caps";
import { ok, type Result } from "@delacour/warden-types/result";
import { UI_EXIT, type UiError, uiError } from "../agent-ui/output";
import { LEASE_CHECK_MS, type LeaseWatch, servedLeaseWatch } from "../commands/driver-serve";
import type { CommandContext } from "../context";
import { defaultSessionKit, finalizeSession, type SessionKit, startPerf } from "./orchestrate";
import { type PerfDeps, runPerf } from "./run";
import { type PerfStartOptions, withCaptureOptions } from "./start";
import { stoppedSuccess } from "./stop";

export type PerfRecordOptions = PerfStartOptions & { duration?: string; analyze?: boolean };

const DEFAULT_DURATION_MS = 10_000;
/** headroom past `--duration` before the session's own cap would end it */
const CAP_SLACK_MS = 10_000;

/** Ctrl-C as an abort signal; tests inject their own. */
export type RecordIo = { interrupt: () => { signal: AbortSignal; dispose: () => void } };

export const defaultRecordIo: RecordIo = {
	interrupt: () => {
		const controller = new AbortController();
		const onSigint = () => controller.abort();
		process.once("SIGINT", onSigint);
		return { signal: controller.signal, dispose: () => process.off("SIGINT", onSigint) };
	},
};

/** Resolve after `ms` (via the injected sleep), or as soon as `signal` aborts; true when it was interrupted. */
async function sleepOrInterrupt(
	sleep: (ms: number) => Promise<void>,
	ms: number,
	signal: AbortSignal
): Promise<boolean> {
	if (signal.aborted) return true;
	const aborted = new Promise<true>((resolve) => signal.addEventListener("abort", () => resolve(true), { once: true }));
	return Promise.race([sleep(ms).then(() => false as const), aborted]);
}

/**
 * The wait of `perf record`: `ms`, in slices of {@link LEASE_CHECK_MS} while `lease` is watched, so it ends within a
 * check of the lease going. `interrupted` = Ctrl-C; `lost` = why the lease is no longer held.
 */
async function waitRecording(
	sleep: (ms: number) => Promise<void>,
	ms: number,
	io: RecordIo,
	lease: LeaseWatch | undefined
): Promise<{ interrupted: boolean; lost?: string }> {
	const interrupt = io.interrupt();
	try {
		if (lease === undefined) return { interrupted: await sleepOrInterrupt(sleep, ms, interrupt.signal) };
		for (let left = ms; ; left -= LEASE_CHECK_MS) {
			if (!lease.held()) return { interrupted: false, lost: lease.lost() ?? "lease lost" };
			if (left <= 0) return { interrupted: false };
			if (await sleepOrInterrupt(sleep, Math.min(left, LEASE_CHECK_MS), interrupt.signal)) return { interrupted: true };
		}
	} finally {
		interrupt.dispose();
	}
}

/** `--duration` in ms (default 10s, at most 5m), or the usage error. */
function recordDuration(raw: string | undefined): Result<number, UiError> {
	const ms = raw === undefined ? DEFAULT_DURATION_MS : parseDuration(raw);
	if (ms !== undefined && ms <= HARD_MAX_DURATION_MS) return ok(ms);
	return {
		success: false,
		error: uiError("usage", `--duration must be a duration like 10s or 2m, at most 5m, got "${raw}"`),
	};
}

/** The lease ended mid-recording: stop the session without touching the device again; the `LEASE_LOST` failure. */
async function stopLost(
	ctx: CommandContext,
	deps: PerfDeps,
	kit: SessionKit,
	id: string,
	lost: string
): Promise<Result<never, UiError>> {
	await finalizeSession(ctx, deps, kit, id, { reason: "device-released", analyze: false, deviceGone: true });
	return { success: false, error: uiError("LEASE_LOST", `${lost}: recording ${id} was stopped`) };
}

/**
 * `warden perf record --duration 10s [same flags as start]`: start, wait, stop, report. Ctrl-C ends the wait early
 * (the session is still stopped and reported, exit 130). The session cap defaults to the duration plus 10s. Served to
 * a host caller, the wait ends once the caller's `--lease` is gone: the session is stopped `device-released` with
 * nothing more read from the device and no report, and the command ends `LEASE_LOST` (exit 11).
 */
export function perfRecord(
	ctx: CommandContext,
	deps: PerfDeps,
	opts: PerfRecordOptions,
	kit: SessionKit = defaultSessionKit,
	io: RecordIo = defaultRecordIo
): Promise<number> {
	return runPerf(ctx, deps, "record", "observe", opts, async (target) => {
		const duration = recordDuration(opts.duration);
		if (!duration.success) return duration;
		const durationMs = duration.data;
		const maxDuration = opts.maxDuration ?? `${Math.ceil((durationMs + CAP_SLACK_MS) / 1000)}s`;
		const started = await startPerf(ctx, deps, kit, target, { ...opts, maxDuration });
		if (!started.success) return started;
		const lease = servedLeaseWatch(ctx, opts.lease);
		const { interrupted, lost } = await waitRecording(kit.io.sleep, durationMs, io, lease);
		if (lost !== undefined) return stopLost(ctx, deps, kit, started.data.session.id, lost);
		const stopped = await finalizeSession(ctx, deps, kit, started.data.session.id, {
			reason: "user",
			analyze: opts.analyze !== false,
			...(opts.yes === true ? { yes: true } : {}),
		});
		if (!stopped.success) return stopped;
		const success = stoppedSuccess(ctx, target, {
			...stopped.data,
			warnings: [...started.data.warnings, ...stopped.data.warnings],
		});
		return ok({ ...success, ...(interrupted ? { exit: UI_EXIT.interrupted } : {}) });
	});
}

/** Wire `record` onto `warden perf`. */
export function registerRecord(
	cmd: Commander,
	ctx: CommandContext,
	done: (code: number) => void,
	deps: PerfDeps
): void {
	withCaptureOptions(
		cmd.command("record").description("start, wait --duration, stop and report in one call (Ctrl-C stops early)")
	)
		.option("--duration <time>", "how long to record (default 10s, max 5m)")
		.option("--no-analyze", "stop without building the report")
		.action(async (opts) => {
			done(await perfRecord(ctx, deps, opts));
		});
}
