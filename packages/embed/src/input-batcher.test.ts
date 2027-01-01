import { describe, expect, test } from "bun:test";
import { createInputBatcher } from "./input-batcher";
import type { InputFrame, TouchPhase } from "./input-frame";

const touch = (phase: TouchPhase, x: number): InputFrame => ({ type: "touch", phase, x, y: 0 });

/** A clock whose timers run when time is moved past them. */
function setup(maxSendsPerSec: number) {
	let now = 0;
	let timer: { at: number; fn: () => void } | undefined;
	const sends: { at: number; frames: InputFrame[] }[] = [];
	const batcher = createInputBatcher({
		maxSendsPerSec,
		send: (frames) => sends.push({ at: now, frames }),
		now: () => now,
		setTimer: (fn, ms) => {
			timer = { at: now + ms, fn };
			return timer;
		},
		clearTimer: () => {
			timer = undefined;
		},
	});
	const advance = (ms: number) => {
		const until = now + ms;
		while (timer && timer.at <= until) {
			const due = timer;
			timer = undefined;
			now = due.at;
			due.fn();
		}
		now = until;
	};
	return { batcher, sends, advance };
}

describe("input batcher", () => {
	test("the first frame goes at once, the next wait for the rate", () => {
		const { batcher, sends, advance } = setup(10);
		batcher.push(touch("down", 0));
		batcher.push(touch("up", 0));
		expect(sends).toEqual([{ at: 0, frames: [touch("down", 0)] }]);
		advance(99);
		expect(sends).toHaveLength(1);
		advance(1);
		expect(sends[1]).toEqual({ at: 100, frames: [touch("up", 0)] });
	});

	test("never over the rate, never out of order; only a run of moves is thinned to its last", () => {
		const { batcher, sends, advance } = setup(10);
		batcher.push(touch("down", 0));
		for (let x = 1; x <= 100; x++) {
			batcher.push(touch("move", x));
			advance(10);
		}
		batcher.push(touch("up", 100));
		batcher.push(touch("down", 5));
		batcher.push(touch("move", 6));
		advance(1_000);
		expect(sends.length).toBeLessThanOrEqual(12);
		for (let i = 1; i < sends.length; i++)
			expect((sends[i]?.at ?? 0) - (sends[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(100);
		const all = sends.flatMap((s) => s.frames);
		expect(all.slice(-4)).toEqual([touch("move", 100), touch("up", 100), touch("down", 5), touch("move", 6)]);
	});

	test("one finger's moves never replace two fingers'", () => {
		const { batcher, sends, advance } = setup(1);
		const both: InputFrame = { type: "multiTouch", phase: "move", touches: [{ id: 1, x: 0, y: 0 }] };
		batcher.push({ type: "goHome" });
		batcher.push(both);
		batcher.push(touch("move", 1));
		advance(1_000);
		expect(sends[1]?.frames).toEqual([both, touch("move", 1)]);
	});

	test("flush sends now; close sends what is left and takes no more", () => {
		const { batcher, sends, advance } = setup(1);
		batcher.push(touch("down", 0));
		batcher.push(touch("move", 1));
		batcher.flush();
		expect(sends).toHaveLength(2);
		batcher.push(touch("up", 1));
		batcher.close();
		batcher.push(touch("down", 2));
		advance(5_000);
		expect(sends.at(-1)?.frames).toEqual([touch("up", 1)]);
	});
});
