import { describe, expect, test } from "bun:test";
import { LOCATION_PRESETS, parseLatLon, parseLocation } from "./location.ts";

describe("parseLocation", () => {
	test("accepts valid coordinates", () => {
		expect(parseLocation("37.7749", " -122.4194 ")).toEqual({ latitude: 37.7749, longitude: -122.4194 });
	});
	test("rejects blanks, text and out-of-range values", () => {
		expect(parseLocation("", "10")).toBeNull();
		expect(parseLocation("abc", "10")).toBeNull();
		expect(parseLocation("91", "10")).toBeNull();
		expect(parseLocation("10", "-181")).toBeNull();
	});
	test("presets are all valid", () => {
		expect(LOCATION_PRESETS).toHaveLength(6);
		for (const p of LOCATION_PRESETS) expect(parseLocation(String(p.latitude), String(p.longitude))).not.toBeNull();
	});
});

describe("parseLatLon", () => {
	test("reads a pasted pair", () => {
		expect(parseLatLon("-36.8485, 174.7633")).toEqual({ latitude: -36.8485, longitude: 174.7633 });
		expect(parseLatLon("  51.5 -0.12 ")).toEqual({ latitude: 51.5, longitude: -0.12 });
	});

	test("refuses anything else", () => {
		expect(parseLatLon("")).toBeNull();
		expect(parseLatLon("51.5")).toBeNull();
		expect(parseLatLon("91, 0")).toBeNull();
		expect(parseLatLon("a, b")).toBeNull();
		expect(parseLatLon("1, 2, 3")).toBeNull();
	});
});
