import { describe, expect, test } from "bun:test";
import { encodeLine, parseStreamIn, parseStreamOut, type StreamIn, type StreamOut } from "./protocol";

const out: StreamOut[] = [
	{ t: "hello", v: 1, platform: "ios", name: "warden-iphone-1", width: 390, height: 844, watch: false },
	{ t: "au", seq: 1, key: true, ptsUs: 5, codec: "avc1.640028", data: "AAAA" },
	{ t: "au", seq: 2, key: false, ptsUs: 6, data: "AAAA" },
	{ t: "input-error", type: "touch", message: "no" },
	{ t: "end", reason: "lease-released" },
	{ t: "error", code: "NOT_OWNER", message: "no" },
];

const input: StreamIn[] = [
	{ t: "input", frame: { type: "touch", phase: "down", x: 1, y: 2 } },
	{ t: "keyframe" },
	{ t: "close" },
];

describe("stream lines", () => {
	test("every message survives encode and parse, one line each", () => {
		for (const message of out) {
			const line = encodeLine(message);
			expect(line.endsWith("\n")).toBe(true);
			expect(line.trimEnd()).not.toContain("\n");
			expect(parseStreamOut(line)).toEqual({ success: true, data: message });
		}
		for (const message of input) expect(parseStreamIn(encodeLine(message))).toEqual({ success: true, data: message });
	});

	test("a line that is not a message is an error that never quotes the line", () => {
		const bad = ["", "secret", "[]", "null", '{"t":"secret"}', '{"t":"input"}', '{"t":"input","frame":{"type":3}}'];
		for (const line of bad) {
			const parsed = parseStreamIn(line);
			expect(parsed.success).toBe(false);
			if (!parsed.success) expect(parsed.error).not.toContain("secret");
		}
	});

	test("an output line with a wrong field is refused, not passed on half typed", () => {
		const bad = [
			'{"t":"au","seq":"1","key":true,"ptsUs":0,"data":""}',
			'{"t":"au","seq":1,"key":true,"ptsUs":0}',
			'{"t":"hello","v":2,"platform":"ios","name":"a","width":1,"height":1,"watch":false}',
			'{"t":"hello","v":1,"platform":"web","name":"a","width":1,"height":1,"watch":false}',
			'{"t":"end","reason":"because"}',
			'{"t":"error","code":"WAT","message":"x"}',
		];
		for (const line of bad) expect(parseStreamOut(line).success).toBe(false);
	});
});
