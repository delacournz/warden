import { describe, expect, test } from "bun:test";
import { deviceCalls, isKnownDeviceCall, parseShimLog, shimScript } from "./shim";

const UDID = "11111111-2222-3333-4444-555555555555";
const record = (...words: string[]) => `${words.join("\t")}\x1e`;

describe("parseShimLog", () => {
	test("one call per record, tool first, arguments that hold newlines kept whole", () => {
		const log = record("xcrun", "simctl", "list") + record("adb", "shell", "a\nb");
		expect(parseShimLog(log)).toEqual([
			{ tool: "xcrun", args: ["simctl", "list"] },
			{ tool: "adb", args: ["shell", "a\nb"] },
		]);
	});

	test("an empty or torn log gives no calls", () => {
		expect(parseShimLog("")).toEqual([]);
		expect(parseShimLog("xcrun\tsimctl")).toEqual([]);
		expect(parseShimLog(record("other", "x"))).toEqual([]);
	});
});

describe("deviceCalls", () => {
	const calls = parseShimLog(
		record("xcrun", "simctl", "list", "devices") +
			record("xcrun", "simctl", "spawn", UDID, "log", "config", "--mode", "private_data:on") +
			record("xcrun", "simctl", "install", UDID, "/tmp/app.app") +
			record("adb", "-s", "emulator-5554", "shell") +
			record("xcrun", "simctl", "io", `id=${UDID}`, "screenshot")
	);

	test("only calls naming the device, split into the known one and the rest", () => {
		const found = deviceCalls(calls, UDID);
		expect(found.known.map((c) => c.args[1])).toEqual(["spawn"]);
		expect(found.unexpected.map((c) => c.args[1])).toEqual(["install", "io"]);
	});

	test("only `simctl spawn <udid> log config` is known", () => {
		expect(isKnownDeviceCall({ tool: "xcrun", args: ["simctl", "spawn", UDID, "log", "show"] }, UDID)).toBe(false);
		expect(isKnownDeviceCall({ tool: "xcrun", args: ["simctl", "spawn", UDID, "launchctl"] }, UDID)).toBe(false);
	});
});

describe("shimScript", () => {
	const script = shimScript({ tool: "xcrun", real: "/usr/bin/xcrun", log: "/w/it's.log", udidFile: "/w/udid" });

	test("logs, refuses the claimed udid, else runs the real tool", () => {
		expect(script.startsWith("#!/bin/sh\n")).toBe(true);
		expect(script).toContain("'/w/it'\\''s.log'");
		expect(script).toContain("exit 97");
		expect(script.trimEnd().endsWith(`exec '/usr/bin/xcrun' "$@"`)).toBe(true);
	});

	test("a tool this machine does not have exits 127", () => {
		expect(shimScript({ tool: "adb", log: "/l", udidFile: "/u" }).trimEnd().endsWith("exit 127")).toBe(true);
	});
});
