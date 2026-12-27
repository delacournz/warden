import { expect, test } from "bun:test";
import type { InputFrame } from "./input-frame";
import { createInputQueue } from "./input-queue";

const touch = (phase: "down" | "move" | "up", x = 0): InputFrame => ({ type: "touch", phase, x, y: 0 });
const settle = () => new Promise<void>((done) => setTimeout(done, 0));

function setup() {
	const sent: InputFrame[][] = [];
	const replies: ReturnType<typeof Promise.withResolvers<void>>[] = [];
	const queue = createInputQueue((frames) => {
		sent.push(frames);
		const reply = Promise.withResolvers<void>();
		replies.push(reply);
		return reply.promise;
	});
	return { sent, replies, queue };
}

test("the first frame goes at once; while it is under way the rest wait, in order, with runs of moves thinned", async () => {
	const { sent, replies, queue } = setup();
	for (const frame of [touch("down"), touch("move", 1), touch("move", 2), touch("up", 3), touch("down", 4)]) {
		queue.push(frame);
	}
	expect(sent).toEqual([[touch("down")]]);
	replies[0]?.resolve();
	await settle();
	expect(sent[1]).toEqual([touch("move", 2), touch("up", 3), touch("down", 4)]);
});

test("a message that failed does not hold up the next", async () => {
	const { sent, replies, queue } = setup();
	queue.push(touch("down"));
	queue.push(touch("up"));
	replies[0]?.reject(new Error("gone"));
	await settle();
	expect(sent).toHaveLength(2);
});

test("clear drops what waits: it was meant for a stream that is over", async () => {
	const { sent, replies, queue } = setup();
	queue.push(touch("down"));
	queue.push(touch("up"));
	queue.clear();
	replies[0]?.resolve();
	await settle();
	expect(sent).toHaveLength(1);
});
