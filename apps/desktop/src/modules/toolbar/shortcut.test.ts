import { describe, expect, test } from "bun:test";
import { shortcutLabel } from "./shortcut.ts";

describe("shortcutLabel", () => {
	test("uses ⌘ on macOS and Ctrl+ elsewhere", () => {
		expect(shortcutLabel("I", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15")).toBe("⌘I");
		expect(shortcutLabel("I", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0")).toBe("Ctrl+I");
	});
});
