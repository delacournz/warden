import type { Point, Rect } from "@delacour/warden-embed/geometry";
import type { Touch } from "@delacour/warden-embed/view/touch";

/** Less than this is not a scroll yet: a press that hardly moves would be a tap. */
const START_PX = 14;
/**
 * The wheel stopped. A trackpad runs out by itself, so the finger must not flick: it lifts once the worker's glide to
 * its last point is over and it has rested there.
 */
const IDLE_MS = 280;
const LINE_PX = 16;
/** The finger stays off the edges, where a drag means something else to a phone. */
const EDGE = 0.12;
/** No pointer has this id. */
const POINTER = -1;

export type WheelLike = { clientX: number; clientY: number; deltaX: number; deltaY: number; deltaMode: number };

const inside = ({ x, y }: Point, { left, top, width, height }: Rect) =>
	x > left + width * EDGE && x < left + width * (1 - EDGE) && y > top + height * EDGE && y < top + height * (1 - EDGE);

/** Turns the wheel and the trackpad's scroll into a finger that drags, and lifts it when they stop. */
export function createWheel(deps: {
	touch: Touch;
	box: () => Rect;
	setTimer: (run: () => void, ms: number) => unknown;
	clearTimer: (timer: unknown) => void;
}): { turn(event: WheelLike): void; lift(): void } {
	let finger: Point | undefined;
	let sum = { x: 0, y: 0 };
	let idle: unknown;

	const lift = () => {
		deps.clearTimer(idle);
		if (finger) deps.touch.up(POINTER, finger.x, finger.y);
		finger = undefined;
		sum = { x: 0, y: 0 };
	};

	return {
		lift,
		turn({ clientX, clientY, deltaX, deltaY, deltaMode }) {
			const scale = deltaMode === 1 ? LINE_PX : 1;
			sum = { x: sum.x - deltaX * scale, y: sum.y - deltaY * scale };
			deps.clearTimer(idle);
			idle = deps.setTimer(lift, IDLE_MS);
			if (!finger) {
				if (Math.hypot(sum.x, sum.y) < START_PX || !deps.touch.down(POINTER, clientX, clientY)) return;
				finger = { x: clientX, y: clientY };
			}
			const next = { x: finger.x + sum.x, y: finger.y + sum.y };
			sum = { x: 0, y: 0 };
			finger = next;
			deps.touch.move(POINTER, next.x, next.y);
			// Out of room: the next turn starts again under the pointer.
			if (!inside(next, deps.box())) lift();
		},
	};
}
