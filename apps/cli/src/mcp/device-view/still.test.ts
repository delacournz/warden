import { expect, test } from "bun:test";
import type { Driver } from "@delacour/warden-e2e/driver/driver.types";
import { ok } from "@delacour/warden-types/result";
import type { UiDevice } from "../../agent-ui/device";
import { testContext } from "../../testing";
import { takeStillWith } from "./still";

const device = { udid: "u", platform: "ios", name: "n" } as unknown as UiDevice;

function fakeDriver(png: Uint8Array | undefined) {
	const calls: string[] = [];
	const driver = {
		screenshot: async (opts?: { path?: string }) => {
			calls.push(`screenshot ${opts?.path ?? "in memory"}`);
			return ok(png === undefined ? {} : { png });
		},
		close: async () => void calls.push("close"),
	} as unknown as Driver;
	return { driver, calls };
}

test("a still is one screenshot in memory, and the driver is closed after it", async () => {
	const { driver, calls } = fakeDriver(new Uint8Array([1, 2]));
	const still = await takeStillWith(async () => ok(driver))(testContext([]), device);
	expect(still).toEqual(ok(new Uint8Array([1, 2])));
	expect(calls).toEqual(["screenshot in memory", "close"]);
});

test("a driver without a picture, or no driver, is an error and leaves nothing open", async () => {
	const { driver, calls } = fakeDriver(undefined);
	expect((await takeStillWith(async () => ok(driver))(testContext([]), device)).success).toBe(false);
	expect(calls).toContain("close");
	const none = await takeStillWith(async () => ({ success: false, error: "gone" }))(testContext([]), device);
	expect(none).toEqual({ success: false, error: "gone" });
});
