import { describe, expect, test } from "bun:test";
import type { InputFrame } from "../../../core/api/device.api.ts";
import { createWardenDevice } from "./device.ts";

function device(ready = true) {
	const sent: InputFrame[] = [];
	const api = createWardenDevice({
		send: async (frame) => {
			if (!ready) throw Object.assign(new Error("not connected"), { code: "NO_INPUT" });
			sent.push(frame);
		},
		screenshot: async () => "/tmp/x.png",
	});
	return { api, sent };
}

describe("createWardenDevice", () => {
	test("home, shake, url, location, typing and keys go out as frames", async () => {
		const { api, sent } = device();
		await api.goHome();
		await api.shake();
		await api.openUrl("myapp://x");
		await api.setLocation(-36.8, 174.7);
		await api.input("hi");
		await api.key("ENTER");
		expect(sent).toEqual([
			{ type: "goHome" },
			{ type: "shake" },
			{ type: "openUrl", url: "myapp://x" },
			{ type: "location", latitude: -36.8, longitude: 174.7 },
			{ type: "input", text: "hi" },
			{ type: "key", key: "ENTER" },
		]);
	});

	test("a tap is a down and an up; a swipe or drag a down, a move and an up", async () => {
		const { api, sent } = device();
		await api.tap(10, 20);
		await api.drag({ fromX: 1, fromY: 2, toX: 3, toY: 4 });
		expect(sent.map((f) => (f.type === "touch" ? `${f.phase} ${f.x},${f.y}` : f.type))).toEqual([
			"down 10,20",
			"up 10,20",
			"down 1,2",
			"move 3,4",
			"up 3,4",
		]);
	});

	test("nothing connected yet is the send's error; screenshot is the window's own", async () => {
		const { api } = device(false);
		await expect(api.goHome()).rejects.toThrow("not connected");
		expect(await api.screenshot()).toBe("/tmp/x.png");
	});
});
