import { expect, test } from "bun:test";
import type { InputFrame } from "@delacour/warden-embed/input-frame";
import { createSender } from "./sender";

const touch = (phase: "down" | "move" | "up"): InputFrame => ({ type: "touch", phase, x: 1, y: 1 });

test("a message refused for the rate goes again after the wait Orca asks for, before anything newer", async () => {
	const sent: InputFrame[][] = [];
	const waits: number[] = [];
	const lost: unknown[] = [];
	let refusals = 2;
	const sender = createSender({
		send: async (frames) => {
			if (refusals-- > 0) throw Object.assign(new Error("too many"), { code: "rate_limited", retryAfterMs: 700 });
			sent.push(frames);
		},
		sleep: async (ms) => void waits.push(ms),
		onLost: (error) => lost.push(error),
	});
	for (const phase of ["down", "move", "up"] as const) sender.push(touch(phase));
	sender.close();
	await Bun.sleep(5);
	expect(sent.flat()).toEqual([touch("down"), touch("move"), touch("up")]);
	expect(waits).toEqual([700, 700]);
	expect(lost).toEqual([]);
});

test("one message is under way at a time, and any other failure is reported, not repeated", async () => {
	const first = Promise.withResolvers<void>();
	let calls = 0;
	const lost: unknown[] = [];
	const sender = createSender({
		send: () => {
			calls += 1;
			return first.promise;
		},
		sleep: async () => undefined,
		onLost: (error) => lost.push(error),
	});
	sender.push(touch("down"));
	sender.push(touch("up"));
	sender.close();
	await Bun.sleep(5);
	expect(calls).toBe(1);
	first.reject(new Error("the worker is gone"));
	await Bun.sleep(5);
	expect(calls).toBe(2);
	expect(lost).toHaveLength(2);
});
