import { describe, expect, test } from "bun:test";
import {
	ACTIONBAR_HEIGHT,
	CAPSULE_HEIGHT,
	CHROME_HEIGHT,
	CHROME_WIDTH,
	DOCK_PADDING,
	SCREEN_PADDING,
	screenPadding,
	TITLEBAR_HEIGHT,
} from "./layout.ts";

describe("window chrome", () => {
	test("vertical chrome is the titlebar, the action bar and the screen padding the markup applies", () => {
		expect(CHROME_HEIGHT).toBe(TITLEBAR_HEIGHT + ACTIONBAR_HEIGHT + SCREEN_PADDING.top + SCREEN_PADDING.bottom);
	});

	test("horizontal chrome is the side padding on both sides", () => {
		expect(CHROME_WIDTH).toBe(SCREEN_PADDING.x * 2);
	});

	test("the CSS padding is built from the same numbers", () => {
		const { top, x, bottom } = SCREEN_PADDING;
		expect(screenPadding()).toBe(`${top}px ${x}px ${bottom}px`);
	});

	test("the dock's capsules sit as far below the screen as above the window's bottom edge", () => {
		const above = SCREEN_PADDING.bottom + DOCK_PADDING.top;
		expect(above).toBe(DOCK_PADDING.bottom);
		expect(ACTIONBAR_HEIGHT).toBe(DOCK_PADDING.top + CAPSULE_HEIGHT + DOCK_PADDING.bottom);
	});
});
