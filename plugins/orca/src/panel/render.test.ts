import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { DeviceStart, Snapshot } from "../protocol";
import { createPanel } from "./render";
import { toView } from "./view-model";

const NOW = 1_800_000_000_000;
const snapshot: Extract<Snapshot, { kind: "ready" }> = {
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
			startedHere: false,
		},
	],
	ended: [
		{ leaseId: "l_0", name: "pixel", platform: "android", reason: "released", endedAt: NOW - 59_000, detach: "done" },
	],
	startable: ["ios", "android"],
	starts: [],
	foreign: [],
};

let root: HTMLElement;
let spoken: HTMLElement;
let clicks: string[];
let show: (at: number, errors?: Record<string, string>, starts?: DeviceStart[]) => void;

beforeEach(() => {
	const window = new Window();
	const document = window.document as unknown as Document;
	Object.assign(globalThis, { document, HTMLElement: window.HTMLElement });
	Object.assign(document, { hasFocus: () => true });
	root = document.createElement("main");
	spoken = document.createElement("p");
	document.body.append(root, spoken);
	clicks = [];
	const panel = createPanel({ root, spoken }, (kind, target) => clicks.push(`${kind} ${target}`));
	show = (at, errors = {}, starts = []) =>
		panel(toView({ snapshot: { ...snapshot, starts }, now: at, busy: undefined, errors }));
});

afterAll(() => {
	for (const name of ["document", "HTMLElement"]) Reflect.deleteProperty(globalThis, name);
});

describe("createPanel", () => {
	const button = () => root.querySelector("button");
	const buttons = () => [...root.querySelectorAll("button")].map((node) => node.textContent);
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

	test("a start keeps its row from click to failure, and keyboard focus stays in it", () => {
		const start = (status: DeviceStart["status"]): DeviceStart[] => [{ platform: "ios", status }];
		show(NOW);
		expect(buttons()).toEqual(["Open", "Live view", "Start iPhone", "Start Android"]);
		root.querySelector<HTMLButtonElement>('[data-key="start ios"]')?.focus();
		show(NOW, {}, start({ kind: "starting", since: NOW - 5_000 }));
		expect(document.activeElement?.textContent).toBe("Cancel");
		const cancel = document.activeElement;
		show(NOW + 60_000, {}, start({ kind: "starting", since: NOW - 5_000 }));
		expect(root.querySelector('[data-clock="start:ios"]')?.textContent).toBe("1 min 5 s");
		expect(document.activeElement).toBe(cancel);
		show(NOW, {}, start({ kind: "cancelling" }));
		show(NOW, {}, start({ kind: "failed", message: "x" }));
		expect(document.activeElement?.textContent).toBe("Try again");
		expect(root.querySelectorAll(".start")).toHaveLength(2);
	});
});
