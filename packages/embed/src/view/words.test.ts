import { expect, test } from "bun:test";
import type { ViewState } from "./controller";
import { wordsFor } from "./words";

const NAME = "warden-iphone-1";

test("the button is there exactly when pressing it can help", () => {
	const states: [ViewState, string | undefined][] = [
		[{ kind: "connecting", name: NAME }, undefined],
		[{ kind: "choosing", devices: [] }, undefined],
		[{ kind: "no_device" }, "Check again"],
		[{ kind: "superseded", name: NAME }, "Show here"],
		[{ kind: "ended", name: NAME, reason: "released" }, undefined],
		[{ kind: "ended", name: NAME, reason: "expired" }, undefined],
		[{ kind: "expired" }, undefined],
		[{ kind: "failed", message: "boom", retry: true }, "Try again"],
		[{ kind: "failed", message: "boom", retry: false }, undefined],
	];
	for (const [state, action] of states) expect(wordsFor(state)?.action, state.kind).toBe(action);
});

test("live and paused have nothing to say over the picture", () => {
	const screen = { width: 1, height: 1 };
	expect(wordsFor({ kind: "live", name: NAME, platform: "ios", screen, stills: false })).toBeUndefined();
	expect(wordsFor({ kind: "paused", name: NAME })).toBeUndefined();
});

test("each state names the device or says what to do next", () => {
	expect(wordsFor({ kind: "connecting", name: NAME })?.title).toContain(NAME);
	expect(wordsFor({ kind: "ended", name: NAME, reason: "released" })?.title).toContain("released");
	expect(wordsFor({ kind: "ended", name: NAME, reason: "expired" })?.title).toContain("expired");
	expect(wordsFor({ kind: "expired" })?.detail).toContain("show the device again");
	expect(wordsFor({ kind: "failed", message: "helper down", retry: true })?.detail).toBe("helper down");
});
