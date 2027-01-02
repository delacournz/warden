import type { Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { passesByWaiting } from "../hosts/remote";

/**
 * The waits before each probe of a runner that dropped a live view, about 35 s in all, plus up to 10 s for each probe that hangs: a relay deploy drops every
 * runner, and one redials within a few seconds of the relay being back.
 */
export const RECONNECT_DELAYS_MS: readonly number[] = [2_000, 3_000, 5_000, 5_000, 5_000, 5_000, 5_000, 5_000];
/** A probe with no answer in this long counts as the runner still being away. */
const PROBE_TIMEOUT_MS = 10_000;

/** What waiting came to: `back` = reopen the stream, `gave_up` = the view fails with its reason. */
export type RunnerWait = "back" | "gave_up" | "stopped" | "lease_gone";

export type WaitForRunnerInput = {
	/** one cheap command on the runner, ended when `signal` aborts */
	probe: (signal: AbortSignal) => Promise<Result<unknown>>;
	probeTimeoutMs?: number;
	leaseAlive: () => boolean;
	signal?: AbortSignal;
};

/** Resolves on abort too, so Ctrl-C never sits out a delay. */
function aborted(signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) resolve();
		else signal?.addEventListener("abort", () => resolve(), { once: true });
	});
}

/** Probe a runner that went away until it answers, its lease ends, Ctrl-C, or a failure waiting can't fix. */
export async function waitForRunner(ctx: CommandContext, input: WaitForRunnerInput): Promise<RunnerWait> {
	const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
	const stop = aborted(input.signal);
	for (const delay of RECONNECT_DELAYS_MS) {
		await Promise.race([sleep(delay), stop]);
		if (input.signal?.aborted) return "stopped";
		if (!input.leaseAlive()) return "lease_gone";
		const cutOff = AbortSignal.timeout(input.probeTimeoutMs ?? PROBE_TIMEOUT_MS);
		const answer = await Promise.race([input.probe(cutOff), stop]);
		if (input.signal?.aborted || answer === undefined) return "stopped";
		if (answer.success) return "back";
		// a dial that was cut off says nothing about why
		if (!cutOff.aborted && !passesByWaiting(answer.error)) return "gave_up";
	}
	return "gave_up";
}
