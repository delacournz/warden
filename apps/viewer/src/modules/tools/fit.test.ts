import { describe, expect, test } from "bun:test";
import { needsScroll } from "./fit.ts";

describe("needsScroll", () => {
	test("the panel scrolls only when its window was capped below the content", () => {
		expect(needsScroll(600, 600)).toBe(false);
		expect(needsScroll(600, 600.4)).toBe(false);
		expect(needsScroll(600, 599.8)).toBe(false);
		expect(needsScroll(1200, 900)).toBe(true);
	});
});
