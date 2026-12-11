import { describe, expect, test } from "bun:test";
import { barTitle } from "./title.ts";

describe("barTitle", () => {
	test("drops the trailing app name and keeps the device and host", () => {
		expect(barTitle("warden-iphone-17-1 · mac · warden")).toBe("warden-iphone-17-1 · mac");
		expect(barTitle("warden-pixel-9 · warden")).toBe("warden-pixel-9");
	});

	test("leaves any other title alone", () => {
		expect(barTitle("warden-iphone-17-1")).toBe("warden-iphone-17-1");
		expect(barTitle(" · warden")).toBe(" · warden");
		expect(barTitle("my wardenphone")).toBe("my wardenphone");
	});
});
