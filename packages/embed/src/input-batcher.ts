import type { InputFrame } from "./input-frame";

export type InputBatcher = {
	push: (frame: InputFrame) => void;
	/** send what waits now, whatever the rate */
	flush: () => void;
	/** flush, then drop anything pushed later */
	close: () => void;
};

type Options = {
	/** most `send` calls a second: a host's message limit */
	maxSendsPerSec: number;
	/** the frames of one message, in order */
	send: (frames: InputFrame[]) => void;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
};

const isMove = (frame: InputFrame | undefined) =>
	(frame?.type === "touch" || frame?.type === "multiTouch") && frame.phase === "move";

/**
 * Input frames for a host that limits how often a view may post: a frame goes at once when the rate allows, else with
 * the next message. Order is kept, and only a run of moves is thinned, to its last: a down or up is never lost.
 */
export function createInputBatcher(options: Options): InputBatcher {
	const now = options.now ?? (() => performance.now());
	const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
	const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
	const gapMs = 1000 / options.maxSendsPerSec;
	let waiting: InputFrame[] = [];
	let sentAt = Number.NEGATIVE_INFINITY;
	let timer: unknown = null;
	let closed = false;

	const flush = () => {
		if (timer !== null) clearTimer(timer);
		timer = null;
		if (waiting.length === 0) return;
		const frames = waiting;
		waiting = [];
		sentAt = now();
		options.send(frames);
	};

	return {
		push(frame) {
			if (closed) return;
			const last = waiting.at(-1);
			if (isMove(frame) && isMove(last) && last?.type === frame.type) waiting.pop();
			waiting.push(frame);
			const wait = sentAt + gapMs - now();
			if (wait <= 0) flush();
			else timer ??= setTimer(flush, wait);
		},
		flush,
		close() {
			flush();
			closed = true;
		},
	};
}
