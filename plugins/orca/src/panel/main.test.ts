import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { Snapshot } from "../protocol";

const POLL_MS = 2_000;
const shot = (workspaceName: string): Snapshot => ({
	kind: "ready",
	workspaceId: workspaceName,
	workspaceName,
	devices: [],
	ended: [],
	startable: [],
	starts: [],
	foreign: [],
});

const real = {
	document: globalThis.document,
	HTMLElement: globalThis.HTMLElement,
	setInterval: globalThis.setInterval,
};
const asked: ((answer: Snapshot) => void)[] = [];
let root: HTMLElement;
let poll: () => void;
let focus: (workspaceId: string) => void;

const answer = async (request: number, snapshot: Snapshot) => {
	asked[request]?.(snapshot);
	await Bun.sleep(0);
};

beforeAll(async () => {
	const window = new Window();
	const document = window.document as unknown as Document;
	document.body.innerHTML = '<main id="root"></main><p id="spoken"></p>';
	root = document.getElementById("root") as HTMLElement;
	Object.assign(globalThis, {
		document,
		HTMLElement: window.HTMLElement,
		setInterval: (run: () => void, every: number) => {
			if (every === POLL_MS) poll = run;
		},
		orca: {
			on: (_: string, handler: (event: { context: { workspaceId: string } }) => void) => {
				focus = (workspaceId) => handler({ context: { workspaceId } });
			},
			plugin: { on: () => {}, request: () => new Promise<Snapshot>((resolve) => asked.push(resolve)) },
		},
	});
	await import("./main");
});

afterAll(() => {
	Object.assign(globalThis, real);
	Reflect.deleteProperty(globalThis, "orca");
});

test("shows answers that take longer than a poll, and never an older one or another workspace's", async () => {
	focus("App");
	poll();
	poll();
	await answer(0, shot("App first"));
	expect(root.textContent).toContain("App first");

	await answer(2, shot("App third"));
	await answer(1, shot("App second"));
	expect(root.textContent).toContain("App third");

	poll();
	focus("Bee");
	await answer(3, shot("App fourth"));
	expect(root.textContent).toContain("App third");
	await answer(4, shot("Bee first"));
	expect(root.textContent).toContain("Bee first");
});
