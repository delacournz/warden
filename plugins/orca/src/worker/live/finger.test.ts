import { expect, test } from "bun:test";
import type { InputFrame } from "@delacour/warden-embed/input-frame";
import { createFinger } from "./finger";

const touch = (phase: "down" | "move" | "up", x: number, y: number): InputFrame => ({ type: "touch", phase, x, y });

function setup() {
	const sent: InputFrame[] = [];
	const sleeps: number[] = [];
	const finger = createFinger({
		send: (frame) => sent.push(frame),
		sleep: async (ms) => void sleeps.push(ms),
	});
	const touches = () => sent.flatMap((frame) => (frame.type === "touch" ? [frame] : []));
	return { finger, sent, sleeps, touches };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a tap goes through as it is, without a wait", async () => {
	const { finger, sent, sleeps } = setup();
	const tap = [touch("down", 5, 6), touch("move", 5, 6), touch("up", 5, 6)];
	finger.push(tap);
	await settled();
	expect(sent).toEqual(tap);
	expect(sleeps).toEqual([]);
});

test("a far move becomes a straight line of small ones, and the finger lifts only after it", async () => {
	const { finger, touches } = setup();
	finger.push([touch("down", 100, 400)]);
	finger.push([touch("move", 100, 330), touch("up", 100, 330)]);
	await settled();
	const ys = touches().map(({ y }) => y);
	expect(ys.length).toBeGreaterThanOrEqual(6);
	expect(ys).toEqual([...ys].sort((a, b) => b - a));
	expect(touches().at(-1)).toMatchObject({ phase: "up", y: 330 });
	expect(touches().filter(({ phase }) => phase === "up")).toHaveLength(1);
});

test("a finger that is behind catches up in fewer steps", async () => {
	const slow = setup();
	slow.finger.push([touch("down", 0, 0), touch("move", 0, 100)]);
	const late = setup();
	late.finger.push([touch("down", 0, 0), touch("move", 0, 100), touch("move", 0, 200)]);
	await settled();
	const before = (all: { y: number }[], y: number) => all.filter((frame) => frame.y < y).length;
	expect(before(late.touches(), 100)).toBeLessThan(before(slow.touches(), 100));
});

test("keys and buttons keep their place, and nothing follows a stop", async () => {
	const { finger, sent } = setup();
	finger.push([touch("down", 0, 0), touch("move", 0, 90), touch("up", 0, 90), { type: "goHome" }]);
	await settled();
	expect(sent.at(-1)).toEqual({ type: "goHome" });
	const count = sent.length;
	finger.stop();
	finger.push([{ type: "goHome" }]);
	await settled();
	expect(sent).toHaveLength(count);
});
