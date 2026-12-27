import { expect, test } from "bun:test";
import type { ExecResult } from "../exec";
import { readTabInput } from "./device-hub";
import { fakeExec, lease } from "./testing";

const KEY = "com.apple.coredevice.dtuhidd.active";
const read = (answer: Partial<ExecResult>, calls: string[] = [], platform: "ios" | "android" = "ios") =>
	readTabInput({ exec: fakeExec({ notifyutil: answer }, calls), env: {} }, lease({ platform }));

test("Device Hub holds the simulator's input", async () => {
	const calls: string[] = [];
	expect(await read({ stdout: `${KEY} 1\n` }, calls)).toBe("device-hub");
	expect(calls).toEqual([`xcrun simctl spawn UDID-1 notifyutil -g ${KEY}`]);
});

test("clear, or unknown (an older Xcode), counts as ready, as in Orca", async () => {
	expect(await read({ stdout: `${KEY} 0\n` })).toBe("ready");
	expect(await read({ code: 1 })).toBe("ready");
});

test("Android has no Device Hub and is not asked", async () => {
	const calls: string[] = [];
	expect(await read({ stdout: `${KEY} 1\n` }, calls, "android")).toBe("ready");
	expect(calls).toEqual([]);
});
