import { expect, test } from "bun:test";
import type { Driver } from "@delacour/warden-e2e/driver/driver.types";
import { ok } from "@delacour/warden-types/result";
import type { UiDevice } from "../../agent-ui/device";
import { testContext } from "../../testing";
import { readDrawnWith, takeStillWith } from "./still";

const device = { udid: "u", platform: "ios", name: "n" } as unknown as UiDevice;

function fakeDriver(png: Uint8Array | undefined) {
	const calls: string[] = [];
	const driver = {
		screenshot: async (opts?: { path?: string; scale?: number }) => {
			calls.push(`screenshot ${opts?.path ?? "in memory"} at ${opts?.scale ?? "full size"}`);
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
	expect(calls).toEqual(["screenshot in memory at 0.5", "close"]);
});

test("Android has no scale to ask for", async () => {
	const { driver, calls } = fakeDriver(new Uint8Array([1]));
	await takeStillWith(async () => ok(driver))(testContext([]), { ...device, platform: "android" });
	expect(calls[0]).toBe("screenshot in memory at full size");
});

test("a driver without a picture, or no driver, is an error and leaves nothing open", async () => {
	const { driver, calls } = fakeDriver(undefined);
	expect((await takeStillWith(async () => ok(driver))(testContext([]), device)).success).toBe(false);
	expect(calls).toContain("close");
	const none = await takeStillWith(async () => ({ success: false, error: "gone" }))(testContext([]), device);
	expect(none).toEqual({ success: false, error: "gone" });
});

test("the shape of a screenshot says which way the app in front draws itself", async () => {
	const shaped = (width: number, height: number) => {
		const png = new Uint8Array(24);
		const view = new DataView(png.buffer);
		view.setUint32(16, width);
		view.setUint32(20, height);
		return fakeDriver(png);
	};
	const read = (driver: Driver) => readDrawnWith(async () => ok(driver))(testContext([]), device);
	const turned = shaped(131, 60);
	expect(await read(turned.driver)).toEqual(ok("landscape"));
	expect(turned.calls).toEqual(["screenshot in memory at 0.05", "close"]);
	expect(await read(shaped(60, 131).driver)).toEqual(ok("portrait"));
	expect((await read(fakeDriver(new Uint8Array([1])).driver)).success).toBe(false);
});
