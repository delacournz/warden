import { expect, test } from "bun:test";
import { createWheel, type WheelLike } from "./wheel";

const BOX = { left: 0, top: 0, width: 200, height: 400 };
const turned = (deltaY: number, over: Partial<WheelLike> = {}): WheelLike => ({
	clientX: 100,
	clientY: 200,
	deltaX: 0,
	deltaY,
	deltaMode: 0,
	...over,
});

function setup() {
	const calls: string[] = [];
	let idle: (() => void) | undefined;
	const say = (what: string) => (_: number, x: number, y: number) => void calls.push(`${what} ${x},${y}`);
	const wheel = createWheel({
		touch: {
			down: (_, x, y) => {
				calls.push(`down ${x},${y}`);
				return true;
			},
			move: say("move"),
			up: say("up"),
			cancel: () => undefined,
		},
		box: () => BOX,
		setTimer: (run) => {
			idle = run;
			return run;
		},
		clearTimer: () => {
			idle = undefined;
		},
	});
	return { wheel, calls, stop: () => idle?.() };
}

test("scrolling down drags the finger up from the pointer, and it lifts when the wheel stops", () => {
	const { wheel, calls, stop } = setup();
	wheel.turn(turned(20));
	wheel.turn(turned(30));
	stop();
	expect(calls).toEqual(["down 100,200", "move 100,180", "move 100,150", "up 100,150"]);
});

test("a nudge never becomes a tap, and lines count as pixels", () => {
	const { wheel, calls, stop } = setup();
	wheel.turn(turned(5));
	stop();
	expect(calls).toEqual([]);
	wheel.turn(turned(3, { deltaMode: 1 }));
	expect(calls).toEqual(["down 100,200", "move 100,152"]);
});

test("a finger that runs out of picture lifts, and starts again under the pointer", () => {
	const { wheel, calls } = setup();
	wheel.turn(turned(170));
	wheel.turn(turned(20));
	expect(calls).toEqual(["down 100,200", "move 100,30", "up 100,30", "down 100,200", "move 100,180"]);
});
