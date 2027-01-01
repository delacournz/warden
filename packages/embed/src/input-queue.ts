import type { InputFrame } from "./input-frame";

export type InputQueue = {
	push(frame: InputFrame): void;
	/** drop what waits */
	clear(): void;
};

const isMove = (frame: InputFrame | undefined) =>
	(frame?.type === "touch" || frame?.type === "multiTouch") && frame.phase === "move";

/**
 * Input frames for a host that answers each message: one is under way at a time, so they arrive in order however slow
 * it is, and what is pushed meanwhile goes together in the next. Only a run of moves is thinned, to its last.
 */
export function createInputQueue(send: (frames: InputFrame[]) => Promise<unknown>): InputQueue {
	let waiting: InputFrame[] = [];
	let busy = false;

	const next = () => {
		if (busy || waiting.length === 0) return;
		const frames = waiting;
		waiting = [];
		busy = true;
		const done = () => {
			busy = false;
			next();
		};
		send(frames).then(done, done);
	};

	return {
		push(frame) {
			const last = waiting.at(-1);
			if (isMove(frame) && isMove(last) && last?.type === frame.type) waiting.pop();
			waiting.push(frame);
			next();
		},
		clear() {
			waiting = [];
		},
	};
}
