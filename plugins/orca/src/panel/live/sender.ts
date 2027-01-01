import { createInputBatcher } from "@delacour/warden-embed/input-batcher";
import type { InputFrame } from "@delacour/warden-embed/input-frame";

/** Orca takes 120 messages in 10 s from a plugin's pages together; the rest are for the list and the hold. */
const SENDS_PER_SEC = 8;
/** Orca said "too many" without saying for how long. */
const RETRY_MS = 1_000;

export type Sender = { push(frame: InputFrame): void; close(): void };

/** How long Orca asks to wait, when a request was refused only for coming too often. */
export function retryAfter(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null || Reflect.get(error, "code") !== "rate_limited") return undefined;
	const ms: unknown = Reflect.get(error, "retryAfterMs");
	return typeof ms === "number" ? ms : RETRY_MS;
}

/**
 * Input on its way to the worker: few messages, one at a time so they stay in order. One refused for the rate goes
 * again, so a finger that went down always comes up.
 */
export function createSender(deps: {
	send: (frames: InputFrame[]) => Promise<unknown>;
	sleep: (ms: number) => Promise<void>;
	onLost: (error: unknown) => void;
}): Sender {
	let waiting: InputFrame[][] = [];
	let busy = false;

	async function deliver(frames: InputFrame[]): Promise<void> {
		for (;;) {
			try {
				await deps.send(frames);
				return;
			} catch (error) {
				const wait = retryAfter(error);
				if (wait === undefined) return deps.onLost(error);
				await deps.sleep(wait);
			}
		}
	}
	async function run(): Promise<void> {
		busy = true;
		while (waiting.length > 0) {
			const frames = waiting.flat();
			waiting = [];
			await deliver(frames);
		}
		busy = false;
	}

	const batcher = createInputBatcher({
		maxSendsPerSec: SENDS_PER_SEC,
		send: (frames) => {
			waiting.push(frames);
			if (!busy) void run();
		},
	});
	return { push: batcher.push, close: batcher.close };
}
