import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { Snapshot } from "../protocol";
import { createPanel } from "./render";
import { toView } from "./view-model";

const NOW = 1_800_000_000_000;
const snapshot: Snapshot = {
	kind: "ready",
	workspaceId: "a",
	workspaceName: "App",
	devices: [
		{
			leaseId: "l_1",
			name: "warden-iphone-17-1",
			platform: "ios",
			matchedBy: "session",
			expiry: { kind: "at", at: NOW + 61_000 },
			tab: { kind: "closed" },
		},
	],
	ended: [
		{ leaseId: "l_0", name: "pixel", platform: "android", reason: "released", endedAt: NOW - 59_000, detach: "done" },
	],
};

let root: HTMLElement;
let spoken: HTMLElement;
let clicks: string[];
let show: (at: number, errors?: Record<string, string>) => void;

beforeEach(() => {
	const window = new Window();
	const document = window.document as unknown as Document;
	Object.assign(globalThis, { document, HTMLElement: window.HTMLElement });
	root = document.createElement("main");
	spoken = document.createElement("p");
	document.body.append(root, spoken);
	clicks = [];
	const panel = createPanel({ root, spoken }, (kind, leaseId) => clicks.push(`${kind} ${leaseId}`));
	show = (at, errors = {}) => panel(toView({ snapshot, now: at, busy: undefined, errors }));
});

afterAll(() => {
	for (const name of ["document", "HTMLElement"]) Reflect.deleteProperty(globalThis, name);
});

describe("createPanel", () => {
	const button = () => root.querySelector("button");
	const time = () => root.querySelector(".time");

	test("the clocks tick without replacing the button under the pointer", () => {
		show(NOW);
		const pressed = button();
		expect(time()?.textContent).toBe("1 min 1 s left");
		show(NOW + 2_000);
		expect(time()?.textContent).toBe("59 s left");
		expect(time()?.className).toBe("time urgent");
		expect(root.querySelector(".ended .muted")?.textContent).toStartWith("Released 1 min ago.");
		expect(button()).toBe(pressed);
		pressed?.click();
		expect(clicks).toEqual(["open l_1"]);
	});

	test("anything else that changes is drawn", () => {
		show(NOW);
		show(NOW, { l_1: "refused" });
		expect(root.querySelector(".status.bad")?.textContent).toBe("refused");
	});

	test("a screen reader hears statuses and errors, not the countdown", () => {
		show(NOW);
		show(NOW + 1_000);
		expect(spoken.textContent).toBe("");
		show(NOW + 2_000, { l_1: "refused" });
		expect(spoken.textContent).toBe("warden-iphone-17-1: refused");
	});
});
