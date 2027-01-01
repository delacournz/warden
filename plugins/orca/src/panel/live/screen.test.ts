import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { LiveHold, LiveOpenResult } from "../../live-protocol";
import type { JsonValue, OrcaFrame } from "../../orca-api";
import { createLiveScreen, type LiveScreen } from "./screen";

const TARGET = { workspaceId: "w1", leaseId: "l_1", name: "<b>phone</b>" };
const NAMES = ["document", "HTMLElement", "MutationObserver", "requestAnimationFrame"] as const;
const before = Object.fromEntries(NAMES.map((name) => [name, Reflect.get(globalThis, name)]));

let list: HTMLElement;
let root: HTMLElement;
let screen: LiveScreen;
let open: LiveOpenResult;
let hold: (answer: LiveHold) => void;
let calls: { name: string; input: JsonValue | undefined }[];
let tabs: string[];

beforeEach(() => {
	const window = new Window();
	const document = window.document as unknown as Document;
	Object.assign(globalThis, {
		document,
		HTMLElement: window.HTMLElement,
		MutationObserver: window.MutationObserver,
		requestAnimationFrame: (run: () => void) => setTimeout(run, 16),
	});
	list = document.createElement("main");
	root = document.createElement("section");
	document.body.append(list, root);
	open = { success: true, data: { name: "phone", platform: "ios", screen: { width: 402, height: 874 } } };
	calls = [];
	tabs = [];
	const orca: OrcaFrame = {
		on: () => ({ dispose: () => undefined }),
		plugin: {
			on: () => ({ dispose: () => undefined }),
			request: async (name, input) => {
				calls.push({ name, input });
				if (name === "live.open") return open;
				if (name !== "live.hold") return null;
				return new Promise((resolve) => {
					hold = resolve;
				});
			},
		},
	};
	screen = createLiveScreen({ list, root, orca, openTab: (leaseId) => tabs.push(leaseId) });
});
afterEach(() => {
	screen.stop();
	for (const name of NAMES) {
		if (before[name] === undefined) Reflect.deleteProperty(globalThis, name);
		else Reflect.set(globalThis, name, before[name]);
	}
});

const part = (name: string) => root.querySelector<HTMLElement>(`[data-live="${name}"]`);
const buttons = () => [...root.querySelectorAll<HTMLElement>('[data-live="actions"] button')];
const settle = () => Bun.sleep(5);

test("a click puts the picture where the list was, and back puts the list back", async () => {
	screen.start(TARGET);
	expect([list.hidden, root.hidden]).toEqual([true, false]);
	expect(part("title")?.textContent).toBe("Connecting to <b>phone</b>");
	expect(root.querySelector("b")).toBeNull();
	await settle();
	expect(root.dataset.state).toBe("live");
	expect(part("notice")?.hidden).toBe(true);
	expect(part("canvas")?.getAttribute("aria-label")).toBe("phone, live iOS screen");
	part("home")?.click();
	await settle();
	expect(calls.at(-1)).toMatchObject({ name: "live.input", input: { frames: [{ type: "goHome" }] } });
	part("back")?.click();
	expect([list.hidden, root.hidden]).toEqual([false, true]);
	expect(calls.at(-1)?.name).toBe("live.close");
});

test("a view that opens by itself leaves the keyboard where the person is typing", async () => {
	const focus = (has: boolean) => {
		document.hasFocus = () => has;
		screen.stop();
		(document.activeElement as HTMLElement | null)?.blur();
		screen.start(TARGET);
		return document.activeElement === part("back");
	};
	expect(focus(false)).toBe(false);
	expect(focus(true)).toBe(true);
});

test("a view replaced elsewhere offers to show here, and does it only on that click", async () => {
	screen.start(TARGET);
	await settle();
	hold({ kind: "superseded" });
	await settle();
	expect(buttons().map((button) => button.textContent)).toEqual(["Show here"]);
	expect(calls.filter(({ name }) => name === "live.open")).toHaveLength(1);
	buttons()[0]?.click();
	expect(calls.filter(({ name }) => name === "live.open")).toHaveLength(2);
});

test("an old warden: says to update it, and Orca's tab stays a way in", async () => {
	open = { success: false, error: { code: "update-needed", message: "" } };
	screen.start(TARGET);
	await settle();
	expect(part("title")?.textContent).toContain("Update warden");
	buttons()[0]?.click();
	expect(tabs).toEqual(["l_1"]);
	expect(list.hidden).toBe(false);
});

test("keys go to the device only while typing is on", async () => {
	screen.start(TARGET);
	await settle();
	const press = (key: string) => {
		const window = document.defaultView as unknown as Window;
		part("canvas")?.dispatchEvent(
			new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event
		);
	};
	press("x");
	part("type")?.click();
	expect(part("type")?.getAttribute("aria-pressed")).toBe("true");
	for (const key of ["h", "i", "Enter", "Escape", "z"]) press(key);
	await Bun.sleep(200);
	const frames = calls.flatMap(({ name, input }) =>
		name === "live.input" ? (input as { frames: JsonValue[] }).frames : []
	);
	expect(frames).toEqual([
		{ type: "input", text: "hi" },
		{ type: "key", key: "ENTER" },
	]);
	expect(part("type")?.getAttribute("aria-pressed")).toBe("false");
});
