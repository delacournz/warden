import { expect, test } from "bun:test";
import type { ExecResult } from "../exec";
import { readRunning } from "./running";
import { fakeExec } from "./testing";

const sims = (...devices: object[]) => ({ stdout: JSON.stringify({ devices: { "iOS-27": devices } }) });
const ask = (
	answer: Partial<ExecResult>,
	devices: { platform: "ios" | "android"; deviceId: string }[],
	refused: number[] = [],
	calls: string[] = []
) =>
	readRunning(
		{ exec: fakeExec({ simctl: answer }, calls), env: {}, refused: async (port) => refused.includes(port) },
		devices
	);
const ios = (deviceId: string) => ({ platform: "ios" as const, deviceId });
const android = (deviceId: string) => ({ platform: "android" as const, deviceId });

test("a simulator runs only while it is booted; one that was deleted does not", async () => {
	const answer = sims({ udid: "A", name: "a", state: "Booted" }, { udid: "B", name: "b", state: "Shutdown" });
	const { down, names } = await ask(answer, [ios("A"), ios("B"), ios("C")]);
	expect([...down]).toEqual(["B", "C"]);
	expect(names.get("A")).toBe("a");
});

test("an emulator is down when nothing listens on its console port; a phone is never asked", async () => {
	const calls: string[] = [];
	const devices = [android("emulator-5554"), android("emulator-5556"), android("R5CT")];
	expect([...(await ask({}, devices, [5556], calls)).down]).toEqual(["emulator-5556"]);
	expect(calls).toEqual([]);
});

test("a device warden is still creating is down, whatever simctl says", async () => {
	const devices = [android("pending:warden-pixel-1"), ios("pending:warden-iphone-1")];
	expect((await ask({ code: 1 }, devices)).down.size).toBe(2);
});

test("without an answer nothing is called down", async () => {
	expect((await ask({ code: 1 }, [ios("A")])).down.size).toBe(0);
	expect((await ask({ stdout: "?" }, [ios("A")])).down.size).toBe(0);
});
