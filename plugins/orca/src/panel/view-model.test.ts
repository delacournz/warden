import { describe, expect, test } from "bun:test";
import type { DeviceCard, EndedDevice, Snapshot, StartStatus } from "../protocol";
import { errorsAfter, layoutOf, spokenOf, timeLeft, toView, type ViewState } from "./view-model";

const NOW = 1_800_000_000_000;
const card = (over: Partial<DeviceCard> = {}): DeviceCard => ({
	leaseId: "l_1",
	name: "warden-iphone-17-1",
	platform: "ios",
	matchedBy: "session",
	expiry: { kind: "at", at: NOW + 125_000 },
	tab: { kind: "closed" },
	startedHere: false,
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
type Ready = Extract<Snapshot, { kind: "ready" }>;
const ready = (devices: DeviceCard[], gone: EndedDevice[] = [], over: Partial<Ready> = {}): Ready => ({
	kind: "ready",
	workspaceId: "a",
	workspaceName: "App",
	devices,
	ended: gone,
	startable: ["ios", "android"],
	starts: [],
	foreign: [],
	...over,
});
const view = (snapshot: Snapshot | undefined, over: Partial<ViewState> = {}) =>
	toView({ snapshot, now: NOW, busy: undefined, errors: {}, ...over });
const cards = (snapshot: Snapshot, over?: Partial<ViewState>) => view(snapshot, over).cards;

describe("messages", () => {
	test("empty: names the workspace, and says how else a device gets here", () => {
		const { message, workspace, hint } = view(ready([]));
		expect(message).toEqual({ title: "No device leased in this workspace" });
		expect(workspace).toBe("App");
		expect(hint).toBe("Devices your agents claim here show up too.");
		expect(view(ready([card()]))).toMatchObject({ workspace: "App" });
		expect(view(ready([card()])).hint).toBeUndefined();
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
		expect(view(undefined)).toEqual({ message: { title: "Loading…" }, foreign: [], cards: [], starts: [], ended: [] });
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

	test("a lease without a countdown says what holds it", () => {
		const text = (by: "command" | "terminal") => timeLeft({ kind: "held", by }, NOW).text;
		expect(text("command")).toBe("held by a running command");
		expect(text("terminal")).toBe("Reserved until its terminal closes");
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
					{ kind: "open", target: "l_1", label: "Open", primary: true, disabled: false },
					{ kind: "live", target: "l_1", label: "Live view", primary: false, disabled: false },
				],
			},
		]);
	});

	test("an open one names the tab, shows it again, and can be detached", () => {
		expect(cards(ready([card({ tab: { kind: "open", input: "ready" } })]))[0]).toMatchObject({
			open: true,
			status: { tone: "good", text: "Open in the Mobile Emulator tab." },
			actions: [
				{ kind: "show", label: "Show", primary: true },
				{ kind: "live", label: "Live view", primary: false },
				{ kind: "close", label: "Detach", primary: false },
			],
		});
	});

	test("held by Device Hub: the live view is the way in, and nobody is told to quit anything", () => {
		const [shown] = cards(ready([card({ tab: { kind: "open", input: "device-hub" } })]));
		expect(shown?.status?.tone).toBe("warning");
		expect(shown?.status?.text).toContain("They work in the live view.");
		expect(shown?.status?.text).not.toMatch(/quit/i);
		expect(shown?.actions).toMatchObject([
			{ kind: "live", label: "Switch to live view", primary: true },
			{ kind: "show", label: "Show", primary: false },
			{ kind: "close", label: "Detach", primary: false },
		]);
	});

	test("with one open, the others say they replace it", () => {
		const two = [card({ tab: { kind: "open", input: "ready" } }), card({ leaseId: "l_2", name: "pixel" })];
		const shown = view(ready(two));
		expect(shown.cards[1]?.actions[0]).toMatchObject({ kind: "open", label: "Open instead", disabled: false });
		expect(shown.notice).toBe(
			"A workspace shows one device at a time. Opening another replaces warden-iphone-17-1 in the Mobile Emulator tab."
		);
		expect(view(ready([card(), card({ leaseId: "l_2" })])).notice).toContain("one device at a time");
		expect(view(ready([card()])).notice).toBeUndefined();
	});

	test("a device the tab cannot show has no button", () => {
		const host = card({ host: "mini", tab: { kind: "unsupported", reason: "other-machine" } });
		expect(cards(ready([host]))[0]).toMatchObject({
			about: "iOS · on mini",
			actions: [],
			status: { tone: "muted", text: "Runs on mini, so the Mobile Emulator tab cannot show it. Use warden view." },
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

	test("one that is not running says so and offers no Open", () => {
		const [shown] = cards(ready([card({ tab: { kind: "down", open: false } })]));
		expect(shown).toMatchObject({ open: false, actions: [], status: { tone: "warning" } });
		expect(shown?.status?.text).toStartWith("Not running");
		const [open] = cards(ready([card({ tab: { kind: "down", open: true } })]));
		expect(open?.actions.map((action) => action.label)).toEqual(["Detach"]);
	});

	test("only a device started here has a Stop, whatever state it is in", () => {
		const labels = (over: Partial<DeviceCard>) =>
			cards(ready([card({ startedHere: true, label: "orca-1f", ...over })])).map((c) => [
				c.about,
				...c.actions.map((action) => action.label),
			])[0];
		expect(labels({})).toEqual(["iOS · started here", "Open", "Live view", "Stop"]);
		expect(labels({ tab: { kind: "open", input: "ready" } })).toEqual([
			"iOS · started here",
			"Show",
			"Live view",
			"Detach",
			"Stop",
		]);
		expect(labels({ tab: { kind: "down", open: false } })).toEqual(["iOS · started here", "Stop"]);
		expect(labels({ matchedBy: "started" })).toEqual(["iOS · started here", "Open", "Stop"]);
		expect(labels({ matchedBy: "started", tab: { kind: "open", input: "device-hub" } })).toEqual([
			"iOS · started here",
			"Show",
			"Detach",
			"Stop",
		]);
		expect(cards(ready([card()]))[0]?.actions.map((action) => action.label)).toEqual(["Open", "Live view"]);
	});

	test("while one request runs every button waits, and a refusal stays on its card", () => {
		const two = ready([card(), card({ leaseId: "l_2" })]);
		const shown = cards(two, { busy: { target: "l_1", kind: "open" }, errors: { l_2: "refused" } });
		expect(shown.map((c) => c.actions[0])).toMatchObject([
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
			{
				leaseId: "l_0",
				name: "warden-iphone-17-1",
				text: "Released 1 min ago. Detached from the Mobile Emulator tab.",
			},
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

describe("starting a device", () => {
	const row = (status?: StartStatus, over: Partial<ViewState> = {}, devices: DeviceCard[] = []) =>
		view(ready(devices, [], { starts: status ? [{ platform: "ios", status }] : [] }), over).starts[0];
	const labels = (shown: ReturnType<typeof row>) => shown?.actions.map(({ label }) => label);

	test("both platforms, prominent only while there is no device", () => {
		const empty = view(ready([])).starts;
		expect(empty.map(({ actions }) => actions)).toEqual([
			[{ kind: "start", target: "ios", label: "Start iPhone", primary: true, disabled: false }],
			[{ kind: "start", target: "android", label: "Start Android", primary: true, disabled: false }],
		]);
		expect(row(undefined, {}, [card()])?.actions[0]?.primary).toBe(false);
		expect(view(ready([], [], { startable: ["android"] })).starts.map(({ platform }) => platform)).toEqual(["android"]);
	});

	test("without warden, or on another machine, there is nothing to start", () => {
		expect(view({ kind: "problem", problem: { code: "no-warden" } }).starts).toEqual([]);
		expect(view({ kind: "problem", problem: { code: "remote-workspace", host: "box" } }).starts).toEqual([]);
	});

	test("under way: since when, and Cancel, which a double click on Start cannot hit", () => {
		const shown = row({ kind: "starting", since: NOW - 65_000 });
		expect(shown).toMatchObject({ text: "Starting iPhone…", clock: "1 min 5 s", tone: "muted" });
		expect(shown?.actions).toMatchObject([{ kind: "cancel", label: "Cancel", disabled: false }]);
		expect(row({ kind: "starting", since: NOW - 300 })?.actions).toMatchObject([{ kind: "cancel", disabled: true }]);
	});

	test("waiting for room says so, with the place in line", () => {
		const text = (queue: { position?: number }) => row({ kind: "starting", since: NOW, queue })?.text;
		expect(text({ position: 2 })).toBe("iPhone is waiting for room on this Mac, 2nd in line.");
		expect(text({ position: 1 })).toBe("iPhone is waiting for room on this Mac, next in line.");
		expect(text({ position: 11 })).toBe("iPhone is waiting for room on this Mac, 11th in line.");
		expect(text({})).toBe("iPhone is waiting for room on this Mac.");
	});

	test("cancelling has no button left", () => {
		expect(row({ kind: "cancelling" })).toMatchObject({ text: "Cancelling iPhone…", actions: [] });
	});

	test("failed: plain words, Try again and Dismiss", () => {
		const failed = (message: string) => row({ kind: "failed", message });
		expect(labels(failed("x"))).toEqual(["Try again", "Dismiss"]);
		expect(failed("no AVD matches profile")).toMatchObject({
			tone: "bad",
			text: "iPhone did not start. No AVD matches profile",
		});
		expect(failed("NO_CAPACITY[ram-budget]: timed out in the boot queue at #1")?.text).toBe(
			"iPhone did not start. This Mac has no room for another device. Stop one and try again."
		);
		expect(failed("SOMETHING_NEW: the disk is full")?.text).toBe("iPhone did not start. The disk is full");
	});

	test("the seconds tick without a redraw or a word to a screen reader", () => {
		const at = (since: number) =>
			view(ready([], [], { starts: [{ platform: "ios", status: { kind: "starting", since } }] }));
		expect(layoutOf(at(NOW - 5_000))).toBe(layoutOf(at(NOW - 6_000)));
		expect(spokenOf(at(NOW - 5_000))).toBe("No device leased in this workspace Starting iPhone…");
	});
});

test("a device in the tab that is not this workspace's is named, with who has it", () => {
	const text = (lease: Ready["foreign"][number]["lease"]) =>
		view(ready([], [], { foreign: [{ deviceId: "U", name: "warden-iphone-17-1", lease }] })).foreign;
	expect(text({ kind: "leased", workspace: "Bee" })).toEqual([
		"warden-iphone-17-1 is in the Mobile Emulator tab, but it is leased in Bee.",
	]);
	expect(text({ kind: "leased" })[0]).toEndWith("but it is leased in another workspace.");
	expect(text({ kind: "none" })[0]).toEndWith("but nothing reserves it: any agent may claim it.");
});
