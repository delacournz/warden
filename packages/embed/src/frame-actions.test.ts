import { describe, expect, test } from "bun:test";
import { createFrameActions } from "./frame-actions";
import type { InputFrame } from "./input-frame";
import { createMultiTouchSession, createTouchSession } from "./touch-session";

describe("frame actions", () => {
	test("a press through a touch session becomes down, move and up frames", () => {
		const sent: InputFrame[] = [];
		const session = createTouchSession(createFrameActions((f) => sent.push(f)));
		session.down({ x: 1, y: 2 }, { x: 0, y: 0 }, 0);
		session.up({ x: 1, y: 2 }, { x: 0, y: 0 }, 40);
		expect(sent).toEqual([
			{ type: "touch", phase: "down", x: 1, y: 2 },
			{ type: "touch", phase: "move", x: 1, y: 2 },
			{ type: "touch", phase: "up", x: 1, y: 2, durationMs: 40, gesture: "tap" },
		]);
	});

	test("two fingers become multiTouch frames", () => {
		const sent: InputFrame[] = [];
		const session = createMultiTouchSession(createFrameActions((f) => sent.push(f)));
		const touches = [
			{ id: 1, x: 0, y: 0 },
			{ id: 2, x: 9, y: 9 },
		];
		session.down(touches, 5, 0);
		session.move(touches, 6, 100);
		session.up(touches, 7);
		expect(sent).toEqual([
			{ type: "multiTouch", phase: "down", touches },
			{ type: "multiTouch", phase: "move", touches },
			{ type: "multiTouch", phase: "up", touches, gesture: "zoom_in" },
		]);
	});
});
