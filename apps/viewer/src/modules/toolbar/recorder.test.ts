import { describe, expect, test } from "bun:test";
import { formatElapsed, pickRecordingFormat, recordingName } from "./recorder.ts";

describe("pickRecordingFormat", () => {
	test("prefers H.264 mp4, then webm", () => {
		expect(pickRecordingFormat(() => true)).toEqual({ mimeType: "video/mp4;codecs=avc1", ext: "mp4" });
		expect(pickRecordingFormat((t) => t.startsWith("video/webm"))).toEqual({
			mimeType: "video/webm;codecs=vp9",
			ext: "webm",
		});
		expect(pickRecordingFormat((t) => t === "video/mp4")).toEqual({ mimeType: "video/mp4", ext: "mp4" });
	});

	test("null when the webview records nothing", () => {
		expect(pickRecordingFormat(() => false)).toBeNull();
	});
});

describe("formatElapsed", () => {
	test("m:ss, then h:mm:ss", () => {
		expect(formatElapsed(0)).toBe("0:00");
		expect(formatElapsed(7_900)).toBe("0:07");
		expect(formatElapsed(65_000)).toBe("1:05");
		expect(formatElapsed(3_725_000)).toBe("1:02:05");
		expect(formatElapsed(-5)).toBe("0:00");
	});
});

describe("recordingName", () => {
	test("device id plus a sortable local timestamp, no path separators", () => {
		const at = new Date(2026, 11, 21, 6, 41, 8);
		expect(recordingName("dev/1", at, "mp4")).toBe("dev-1-2026-12-21-064108.mp4");
	});
});
