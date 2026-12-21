import { describe, expect, test } from "bun:test";
import { needsScroll, resizedElsewhere } from "./fit.ts";

describe("needsScroll", () => {
	test("the panel scrolls only when its window was capped below the content", () => {
		expect(needsScroll(600, 600)).toBe(false);
		expect(needsScroll(600, 600.4)).toBe(false);
		expect(needsScroll(600, 599.8)).toBe(false);
		expect(needsScroll(1200, 900)).toBe(true);
	});
});

describe("resizedElsewhere", () => {
	test("a window the OS made shorter than the fit asks for the fit again", () => {
		expect(resizedElsewhere(700, 887)).toBe(true);
		expect(resizedElsewhere(900, 887)).toBe(true);
	});

	test("the window at the height the fit answered is left alone, rounding included", () => {
		expect(resizedElsewhere(887, 887)).toBe(false);
		expect(resizedElsewhere(694, 694.4)).toBe(false);
	});

	test("nothing is asked again before the first fit answers", () => {
		expect(resizedElsewhere(900, 0)).toBe(false);
	});
});
