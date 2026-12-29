import { describe, expect, test } from "bun:test";
import type { DeviceCard, EndedDevice, Snapshot } from "../protocol";
import { errorsAfter, timeLeft, toView, type ViewState } from "./view-model";

const NOW = 1_800_000_000_000;
const card = (over: Partial<DeviceCard> = {}): DeviceCard => ({
	leaseId: "l_1",
	name: "warden-iphone-17-1",
	platform: "ios",
	matchedBy: "session",
	expiry: { kind: "at", at: NOW + 125_000 },
	tab: { kind: "closed" },
	...over,
});
const ended: EndedDevice = {
	leaseId: "l_0",
	name: "warden-iphone-17-1",
	platform: "ios",
	reason: "released",
	endedAt: NOW - 61_000,
	detach: "done",
};
const ready = (devices: DeviceCard[], gone: EndedDevice[] = []): Snapshot => ({
	kind: "ready",
	workspaceId: "a",
	workspaceName: "App",
	devices,
	ended: gone,
});
const view = (snapshot: Snapshot | undefined, over: Partial<ViewState> = {}) =>
	toView({ snapshot, now: NOW, busy: undefined, errors: {}, ...over });
const cards = (snapshot: Snapshot, over?: Partial<ViewState>) => view(snapshot, over).cards;

describe("messages", () => {
	test("empty: says how a device gets here", () => {
		expect(view(ready([])).message).toEqual({
			title: "No device leased in this workspace",
			detail: "Devices appear here when an agent in this workspace claims one:",
			command: "warden claim ios",
		});
	});

	test("every problem has its own words", () => {
		const title = (problem: Extract<Snapshot, { kind: "problem" }>["problem"]) =>
			view({ kind: "problem", problem }).message;
		expect(title({ code: "no-workspace" })?.title).toBe("No workspace open");
		expect(title({ code: "no-warden" })?.title).toBe("warden was not found");
		expect(title({ code: "remote-workspace", host: "ssh:box" })?.detail).toContain("ssh:box");
		expect(title({ code: "warden-failed", message: "store is locked" })?.detail).toBe("store is locked");
	});

	test("nothing but a loading line before the first answer", () => {
		expect(view(undefined)).toEqual({ message: { title: "Loading…" }, cards: [], ended: [] });
	});
});

describe("time left", () => {
	test.each([
		[125_000, "2 min 5 s left", false],
		[3_720_000, "1 h 2 min left", false],
		[59_000, "59 s left", true],
		[-5, "ending now", true],
	])("%p ms", (ms, text, urgent) => {
		expect(timeLeft({ kind: "at", at: NOW + ms }, NOW)).toEqual({ text, urgent });
	});

	test("a lease a running command holds", () => {
		expect(timeLeft({ kind: "held" }, NOW)).toEqual({ text: "held by a running command", urgent: false });
	});
});

describe("cards", () => {
	test("a closed device can be opened", () => {
		expect(cards(ready([card({ label: "checkout" })]))).toEqual([
			{
				leaseId: "l_1",
				name: "warden-iphone-17-1",
				about: "iOS · checkout",
				time: { text: "2 min 5 s left", urgent: false },
				open: false,
				actions: [
					{ kind: "open", label: "Open", disabled: false },
					{ kind: "live", label: "Live view", disabled: false },
				],
			},
		]);
	});

	test("an open one points at the tab and can be closed", () => {
		expect(cards(ready([card({ tab: { kind: "open", input: "ready" } })]))[0]).toMatchObject({
			open: true,
			status: { tone: "good", text: "Open in this workspace's emulator tab." },
			actions: [
				{ kind: "live", label: "Live view" },
				{ kind: "close", label: "Detach" },
			],
		});
	});

	test("held by Device Hub: the live view is the way in, and nobody is told to quit anything", () => {
		const [shown] = cards(ready([card({ tab: { kind: "open", input: "device-hub" } })]));
		expect(shown?.status?.tone).toBe("warning");
		expect(shown?.status?.text).toContain("The live view takes them.");
		expect(shown?.status?.text).not.toMatch(/quit/i);
		expect(shown?.actions).toEqual([
			{ kind: "live", label: "Switch to live view", primary: true, disabled: false },
			{ kind: "close", label: "Detach", disabled: false },
		]);
	});

	test("with one open, the others say they replace it", () => {
		const two = [card({ tab: { kind: "open", input: "ready" } }), card({ leaseId: "l_2", name: "pixel" })];
		const shown = view(ready(two));
		expect(shown.cards[1]?.actions[0]).toEqual({ kind: "open", label: "Open instead", disabled: false });
		expect(shown.notice).toBe(
			"A workspace shows one device at a time. Opening another replaces warden-iphone-17-1 in the emulator tab."
		);
		expect(view(ready([card(), card({ leaseId: "l_2" })])).notice).toContain("one device at a time");
		expect(view(ready([card()])).notice).toBeUndefined();
	});

	test("a device the tab cannot show has no button", () => {
		const host = card({ host: "mini", tab: { kind: "unsupported", reason: "other-machine" } });
		expect(cards(ready([host]))[0]).toMatchObject({
			about: "iOS · on mini",
			actions: [],
			status: { tone: "muted", text: "Runs on mini, so Orca's emulator tab cannot show it. Use warden view." },
		});
	});

	test("a lease matched only by its folder says so", () => {
		expect(cards(ready([card({ matchedBy: "cwd" })]))[0]?.about).toBe("iOS · matched by folder");
	});

	test("one whose agent is gone can only be detached", () => {
		const left = card({ matchedBy: "opened", tab: { kind: "open", input: "device-hub" } });
		const [shown] = cards(ready([left]));
		expect(shown?.about).toBe("iOS · its agent is gone");
		expect(shown?.actions.map((action) => action.label)).toEqual(["Detach"]);
	});

	test("while one request runs every button waits, and a refusal stays on its card", () => {
		const two = ready([card(), card({ leaseId: "l_2" })]);
		const shown = cards(two, { busy: { leaseId: "l_1", kind: "open" }, errors: { l_2: "refused" } });
		expect(shown.map((c) => c.actions[0])).toEqual([
			{ kind: "open", label: "Opening…", disabled: true },
			{ kind: "open", label: "Open", disabled: true },
		]);
		expect(shown[1]?.status).toEqual({ tone: "bad", text: "refused" });
	});
});

test("an open that worked after all drops its error; a failed detach keeps its own", () => {
	const closed = ready([card()]);
	const open = ready([card({ tab: { kind: "open", input: "ready" } })]);
	const errors = { l_1: "no answer within 60000 ms" };
	expect(errorsAfter(errors, closed, closed)).toEqual(errors);
	expect(errorsAfter(errors, closed, open)).toEqual({});
	expect(errorsAfter(errors, open, open)).toEqual(errors);
});

describe("ended", () => {
	const text = (over: Partial<EndedDevice>) => view(ready([], [{ ...ended, ...over }])).ended[0]?.text;

	test("why it ended, and that the tab let go", () => {
		expect(view(ready([], [ended])).ended).toEqual([
			{ leaseId: "l_0", name: "warden-iphone-17-1", text: "Released 1 min ago. Detached from the emulator tab." },
		]);
		expect(text({ reason: "expired" })).toStartWith("Lease expired");
		expect(text({ reason: "reassigned" })).toStartWith("Leased by another session");
		expect(text({ reason: "unknown" })).toStartWith("warden stopped answering");
		expect(text({ endedAt: NOW - 3_000 })).toStartWith("Released just now.");
	});

	test("a detach Orca has not confirmed is not claimed as done", () => {
		expect(text({ detach: "pending" })).toBe("Released 1 min ago. Orca has not detached it yet; retrying.");
	});
});
