import { expect, test } from "bun:test";
import { usesNativeView } from "./uses-native-view.ts";

const WEBKIT = "AppleWebKit/605.1.15 (KHTML, like Gecko)";

test("only Linux's WebKitGTK gets the app-drawn picture", () => {
	expect(usesNativeView(`Mozilla/5.0 (X11; Linux x86_64) ${WEBKIT} Version/60.5 Safari/605.1.15`)).toBe(true);
	expect(usesNativeView(`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${WEBKIT}`)).toBe(false);
	expect(usesNativeView("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0 Edg/142.0")).toBe(
		false
	);
	expect(usesNativeView("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/142.0 Safari/537.36")).toBe(false);
});
