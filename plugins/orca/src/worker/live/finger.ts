import type { InputFrame } from "@delacour/warden-embed/input-frame";

/** About as long as the panel waits between two messages, so a drag looks as smooth as the finger was. */
const GLIDE_MS = 110;
const STEP_MS = 16;

type Move = Extract<InputFrame, { type: "touch" }>;

/**
 * The view's input frames on their way to the device, in order. Orca lets a panel send only a few messages a second,
 * so a drag arrives as far-apart points; the finger glides from one to the next.
 */
export function createFinger(deps: { send: (frame: InputFrame) => void; sleep: (ms: number) => Promise<void> }): {
	push(frames: readonly InputFrame[]): void;
	stop(): void;
} {
	let waiting: InputFrame[] = [];
	let at: { x: number; y: number } | undefined;
	let busy = false;
	let stopped = false;

	async function glide(from: { x: number; y: number }, to: Move): Promise<void> {
		// A next move already here means this one is late.
		const steps = Math.ceil(GLIDE_MS / STEP_MS / (waiting.some(({ type }) => type === "touch") ? 2 : 1));
		for (let step = 1; step < steps && !stopped; step++) {
			const share = step / steps;
			deps.send({ ...to, x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share });
			await deps.sleep(STEP_MS);
		}
	}

	async function follow(touch: Move): Promise<void> {
		const { x, y, phase } = touch;
		if (phase === "move" && at && (at.x !== x || at.y !== y)) await glide(at, touch);
		at = phase === "up" ? undefined : { x, y };
	}

	async function run(): Promise<void> {
		busy = true;
		for (let frame = waiting.shift(); frame && !stopped; frame = waiting.shift()) {
			if (frame.type === "touch") await follow(frame);
			if (!stopped) deps.send(frame);
		}
		busy = false;
	}

	return {
		push(frames) {
			waiting.push(...frames);
			if (!busy && !stopped) void run();
		},
		stop() {
			stopped = true;
			waiting = [];
		},
	};
}
