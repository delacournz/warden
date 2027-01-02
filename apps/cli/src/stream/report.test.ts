import { describe, expect, test } from "bun:test";
import { LINUX_UNAVAILABLE } from "./publisher";
import { streamReport } from "./report";

const linux = {
	platform: "linux",
	arch: "x64",
	env: {},
	execPath: "/opt/warden/bin/warden",
	wardenHome: "/home/ci/.warden",
	version: "1.0.0",
	exists: () => false,
	realpath: (path: string) => path,
};

describe("streamReport", () => {
	test("Linux without the helper: information, screenshots in use", () => {
		expect(streamReport(linux)).toEqual([
			{ name: "stream-publisher", level: "optional", status: "ok", detail: `${LINUX_UNAVAILABLE}; screenshots in use` },
			{
				name: "stream-capture",
				level: "optional",
				status: "ok",
				detail: "screenshots (live video would capture with adb screenrecord)",
			},
		]);
	});

	test("Linux with the helper: where it is, and what it captures with", () => {
		const path = "/opt/warden/bin/warden-stream";
		expect(streamReport({ ...linux, exists: (p: string) => p === path })).toEqual([
			{ name: "stream-publisher", level: "optional", status: "ok", detail: `${path} (helper)` },
			{
				name: "stream-capture",
				level: "optional",
				status: "ok",
				detail: "adb screenrecord (the emulator's own H.264 encoder)",
			},
		]);
	});

	test("a WARDEN_STREAM_PATH that names nothing is worth a warning", () => {
		const [publisher] = streamReport({ ...linux, env: { WARDEN_STREAM_PATH: "/nope" } });
		expect(publisher?.status).toBe("warn");
		expect(publisher?.detail).toContain("WARDEN_STREAM_PATH=/nope does not exist");
	});

	test("Apple silicon: only the capture source (the publisher row is doctor-helper's)", () => {
		expect(streamReport({ ...linux, platform: "darwin", arch: "arm64" })).toEqual([
			{
				name: "stream-capture",
				level: "optional",
				status: "ok",
				detail: "iOS: warden-simd; Android: the emulator's gRPC frames (warden-emud), else adb screenrecord",
			},
		]);
	});

	test.each([
		["darwin", "x64"],
		["win32", "x64"],
	])("%s-%s has no rows", (platform, arch) => {
		expect(streamReport({ ...linux, platform, arch })).toEqual([]);
	});
});
