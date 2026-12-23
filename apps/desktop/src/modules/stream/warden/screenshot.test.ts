import { describe, expect, test } from "bun:test";
import { createScreenshotRequests, type ScreenshotChunk, screenshotName } from "./screenshot.ts";

describe("screenshotName", () => {
	test("the device's name and the local time to the second", () => {
		const at = new Date(2026, 11, 11, 10, 21, 45);
		expect(screenshotName("warden-iphone-17-1 · mac · warden", at)).toBe("warden-iphone-17-1-20261211-102145.png");
	});

	test("unsafe characters become dashes, and an empty name falls back", () => {
		const at = new Date(2026, 0, 2, 3, 4, 5);
		expect(screenshotName("iPhone 17 Pro (iOS 26)", at)).toBe("iPhone-17-Pro-iOS-26-20260102-030405.png");
		expect(screenshotName(" · mac", at)).toBe("screenshot-20260102-030405.png");
	});
});

function harness(send: (id: string) => Promise<void> = async () => undefined) {
	const sent: string[] = [];
	const timers: Array<() => void> = [];
	const requests = createScreenshotRequests({
		send: async (id) => {
			sent.push(id);
			await send(id);
		},
		setTimer: (fn) => {
			timers.push(fn);
			return timers.length as unknown as ReturnType<typeof setTimeout>;
		},
		clearTimer: () => undefined,
	});
	return { sent, timers, requests };
}

const chunk = (id: string, seq: number, last: boolean, data: string): ScreenshotChunk => ({
	t: "screenshot",
	id,
	seq,
	last,
	data,
});

describe("createScreenshotRequests", () => {
	test("the pieces for the request's id are joined and decoded on the last one", async () => {
		const h = harness();
		const shot = h.requests.request();
		expect(h.sent).toEqual(["s1"]);
		h.requests.accept(chunk("other", 0, true, "AA=="));
		h.requests.accept(chunk("s1", 0, false, "AQID"));
		h.requests.accept(chunk("s1", 1, true, "BAUG"));
		expect(await shot).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));
	});

	test("an error reply, a piece out of order, a send that fails or no answer reject", async () => {
		const h = harness();
		const failed = h.requests.request();
		h.requests.accept({ t: "screenshot", id: "s1", error: "simctl failed" });
		await expect(failed).rejects.toThrow("simctl failed");

		const jumbled = h.requests.request();
		h.requests.accept(chunk("s2", 1, true, "AQID"));
		await expect(jumbled).rejects.toThrow("out of order");

		const late = h.requests.request();
		h.timers.at(-1)?.();
		await expect(late).rejects.toThrow("in time");

		const closed = harness(async () => {
			throw new Error("the stream isn't connected yet");
		});
		await expect(closed.requests.request()).rejects.toThrow("isn't connected");
	});

	test("cancel fails what is still pending", async () => {
		const h = harness();
		const shot = h.requests.request();
		h.requests.cancel();
		await expect(shot).rejects.toThrow("the stream ended");
	});
});
