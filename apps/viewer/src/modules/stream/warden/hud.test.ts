import { describe, expect, test } from "bun:test";
import { decodedRate, hudLine, pathLabel } from "./hud.ts";

describe("pathLabel", () => {
	test("names the selected pair the way the HUD shows it", () => {
		expect(pathLabel("host", "lan")).toBe("P2P lan");
		expect(pathLabel("host", "loopback")).toBe("P2P lan");
		expect(pathLabel("host", "tailnet")).toBe("P2P tailnet");
		expect(pathLabel("host", "public")).toBe("P2P public");
		expect(pathLabel("srflx", "public")).toBe("P2P srflx");
		expect(pathLabel("prflx", "lan")).toBe("P2P srflx");
		expect(pathLabel("relay", "public")).toBe("TURN");
		expect(pathLabel("host", undefined)).toBe("P2P");
		expect(pathLabel(undefined, undefined)).toBe("…");
	});
});

describe("hudLine", () => {
	test("fps, RTT, bitrate and path in one short line", () => {
		expect(hudLine({ fps: 59.4, rttMs: 0.42, bitrate: 3_250_000, path: "host", network: "lan" })).toBe(
			"59 fps · 0.4 ms · 3.3 Mb/s · P2P lan"
		);
		expect(hudLine({ fps: 30, rttMs: 125.4, bitrate: 900_000, path: "relay", network: "public" })).toBe(
			"30 fps · 125 ms · 0.9 Mb/s · TURN"
		);
		expect(hudLine({ fps: 1, bitrate: 0 })).toBe("1 fps · – ms · 0.0 Mb/s · …");
	});

	test("the window's own decoded rate wins over the publisher's sent rate when known", () => {
		expect(hudLine({ fps: 60, bitrate: 1_000_000, path: "host", network: "tailnet" }, 57.6)).toBe(
			"58 fps · – ms · 1.0 Mb/s · P2P tailnet"
		);
	});
});

describe("decodedRate", () => {
	test("frames per second between two samples", () => {
		expect(decodedRate(undefined, { framesDecoded: 10, timestamp: 1000 })).toBeUndefined();
		expect(decodedRate({ framesDecoded: 10, timestamp: 1000 }, { framesDecoded: 68, timestamp: 2000 })).toBe(58);
		expect(decodedRate({ framesDecoded: 10, timestamp: 1000 }, { framesDecoded: 10, timestamp: 1000 })).toBeUndefined();
	});
});
