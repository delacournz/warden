import { describe, expect, test } from "bun:test";
import { isMdnsCandidate, parseInbound } from "./signal.ts";

describe("parseInbound", () => {
	test("reads the publisher's lines and __device-stream's own", () => {
		expect(parseInbound({ t: "offer", sdp: "v=0" })).toEqual({ t: "offer", sdp: "v=0" });
		expect(parseInbound({ t: "candidate", candidate: "c", sdpMid: "0", sdpMLineIndex: 0 })).toEqual({
			t: "candidate",
			candidate: "c",
			sdpMid: "0",
			sdpMLineIndex: 0,
		});
		expect(parseInbound({ t: "end-of-candidates" })).toEqual({ t: "end-of-candidates" });
		expect(parseInbound({ t: "state", state: "connected" })).toEqual({ t: "state", state: "connected" });
		expect(parseInbound({ t: "screen", platform: "ios", width: 402, height: 874 })).toEqual({
			t: "screen",
			width: 402,
			height: 874,
		});
		expect(parseInbound({ t: "stays-running", reason: "it was already running when leased" })).toEqual({
			t: "stays-running",
			reason: "it was already running when leased",
		});
		expect(parseInbound({ t: "stays-running" })).toBeUndefined();
		expect(parseInbound({ t: "shutdown-deletes" })).toEqual({ t: "shutdown-deletes" });
		expect(parseInbound({ t: "input-error", type: "shake", message: "no" })).toEqual({
			t: "input-error",
			type: "shake",
			message: "no",
		});
		expect(parseInbound({ t: "error", code: "SOURCE", message: "gone" })).toEqual({
			t: "error",
			code: "SOURCE",
			message: "gone",
		});
	});

	test("screenshot pieces and screenshot errors are read whole; a piece without its fields is dropped", () => {
		expect(parseInbound({ t: "screenshot", id: "s1", seq: 0, last: true, data: "AQID" })).toEqual({
			t: "screenshot",
			id: "s1",
			seq: 0,
			last: true,
			data: "AQID",
		});
		expect(parseInbound({ t: "screenshot", id: "s1", error: "nope" })).toEqual({
			t: "screenshot",
			id: "s1",
			error: "nope",
		});
		expect(parseInbound({ t: "screenshot", id: "s1", seq: 0, data: "AQID" })).toBeUndefined();
		expect(parseInbound({ t: "screenshot", seq: 0, last: true, data: "AQID" })).toBeUndefined();
	});

	test("stats keep the fields the HUD shows", () => {
		expect(
			parseInbound({ t: "stats", fps: 59.5, bitrate: 3e6, rttMs: 0.4, path: "host", network: "lan", x: 1 })
		).toEqual({
			t: "stats",
			fps: 59.5,
			bitrate: 3e6,
			rttMs: 0.4,
			path: "host",
			network: "lan",
		});
		expect(parseInbound({ t: "stats", fps: 1, bitrate: 2 })).toEqual({ t: "stats", fps: 1, bitrate: 2 });
	});

	test("reads __device-stream's conditions line", () => {
		expect(
			parseInbound({
				t: "conditions",
				id: "vt-1",
				platform: "ios",
				appearance: "dark",
				a11y: {},
				permissions: {},
				changed: ["appearance"],
			})
		).toEqual({
			t: "conditions",
			conditions: {
				id: "vt-1",
				platform: "ios",
				appearance: "dark",
				a11y: {},
				permissions: {},
				changed: ["appearance"],
				skipped: [],
			},
		});
		expect(parseInbound({ t: "conditions" })).toBeUndefined();
	});

	test("anything else is ignored", () => {
		expect(parseInbound({ t: "keyframe-request", reason: "pli" })).toBeUndefined();
		expect(parseInbound({ t: "offer" })).toBeUndefined();
		expect(parseInbound("offer")).toBeUndefined();
		expect(parseInbound(null)).toBeUndefined();
	});
});

describe("isMdnsCandidate", () => {
	test("a .local host candidate is mDNS; an IP is not", () => {
		expect(isMdnsCandidate("candidate:1 1 udp 2113937151 3f0b-uuid.local 54321 typ host generation 0")).toBe(true);
		expect(isMdnsCandidate("candidate:1 1 udp 2113937151 192.168.1.9 54321 typ host")).toBe(false);
		expect(isMdnsCandidate("")).toBe(false);
	});
});
