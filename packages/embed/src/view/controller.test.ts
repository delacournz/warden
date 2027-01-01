import { afterEach, describe, expect, test } from "bun:test";
import type { FramesReply, OpenReply, ViewChoice, ViewError, ViewStart } from "../device-view";
import type { AccessUnit } from "../protocol";
import {
	createDeviceView,
	type DeviceViewOptions,
	type Picture,
	type ViewState,
	type ViewTransport,
} from "./controller";

const stops: (() => void)[] = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

const START: ViewStart = { kind: "device", token: "T", name: "iPhone", platform: "ios", message: "" };
const OPEN: OpenReply = {
	state: "open",
	sessionId: "S",
	name: "iPhone",
	platform: "ios",
	screen: { width: 390, height: 844 },
};
const unit = (seq: number): AccessUnit => ({ seq, key: seq === 1, ptsUs: seq, codec: "avc1.640028", data: "AA==" });
const live = (...seqs: number[]): FramesReply => ({
	state: "live",
	count: seqs.length,
	dropped: 0,
	...(seqs.length > 0 ? { pictures: { kind: "units", units: seqs.map(unit) } } : {}),
});
const PIXEL: ViewChoice = { token: "T2", name: "Pixel", platform: "android" };
const refused = (code: ViewError["code"], message: string = code) => ({
	success: false as const,
	error: { code, message },
});
type Answer<T> = T | ReturnType<typeof refused> | Error;

const wait = (ms = 5) => new Promise<void>((done) => setTimeout(done, ms));
async function until(check: () => boolean): Promise<void> {
	for (let i = 0; i < 300 && !check(); i++) await wait(2);
	expect(check()).toBe(true);
}

/** A scripted server: each `open` / `frames` takes the next answer; the last `frames` one repeats, slowly. */
function setup(
	script: { open?: Answer<OpenReply>[]; frames?: Answer<FramesReply>[]; lists?: ViewChoice[][]; video?: boolean } = {},
	more: Partial<DeviceViewOptions> = {}
) {
	const calls: string[] = [];
	const opens = [...(script.open ?? [OPEN])];
	const lists = [...(script.lists ?? [[PIXEL]])];
	const batches = [...(script.frames ?? [live(1), live()])];
	const say = async <T extends object>(answer: Answer<T> | undefined) => {
		if (answer instanceof Error) throw answer;
		if (answer === undefined) throw new Error("the script ran out");
		return "success" in answer ? (answer as ReturnType<typeof refused>) : { success: true as const, data: answer as T };
	};
	const framesArgs: Parameters<ViewTransport["frames"]>[0][] = [];
	const transport: ViewTransport = {
		list: async () => {
			calls.push("list");
			return { success: true, data: { devices: lists.shift() ?? [] } };
		},
		open: (args) => {
			calls.push(`open ${args.reason}`);
			return say(opens.length > 1 ? opens.shift() : opens[0]);
		},
		frames: async (args) => {
			framesArgs.push(args);
			await wait(1);
			return say(batches.length > 1 ? batches.shift() : batches[0]);
		},
		input: async ({ frames }) => {
			calls.push(`input ${frames.map((f) => f.type).join(",")}`);
			return { success: true, data: { refused: [] } };
		},
		close: async () => {
			calls.push("close");
			return { success: true, data: undefined };
		},
	};
	const states: ViewState[] = [];
	const shown: Picture[] = [];
	const view = createDeviceView({
		transport,
		viewer: "v1",
		video: script.video ?? true,
		show: (picture) => shown.push(picture),
		onState: (state) => states.push(state),
		times: { hideAfterMs: 10, retryMs: 1, stillsEveryMs: 1 },
		...more,
	});
	stops.push(() => view.dispose());
	const kind = () => states.at(-1)?.kind;
	return { view, calls, states, shown, framesArgs, kind };
}

const kinds = (states: ViewState[]) => states.map((s) => s.kind);

describe("connecting and playing", () => {
	test("waits until it is visible, then connects and goes live with the first picture", async () => {
		const { view, calls, states, shown, framesArgs, kind } = setup();
		view.start(START);
		await wait();
		expect(calls).toEqual([]);
		view.setVisible(true);
		await until(() => kind() === "live");
		expect(kinds(states)).toEqual(["connecting", "live"]);
		expect(calls).toEqual(["open mount"]);
		expect(shown[0]).toMatchObject({ kind: "units", fresh: true });
		await until(() => framesArgs.length > 2);
		expect(framesArgs.map((a) => a.since).slice(0, 3)).toEqual([0, 1, 1]);
	});

	test("a refused device_view shows why, and no call is made", async () => {
		const { view, calls, states } = setup();
		view.setVisible(true);
		view.refuse("lease L1 is not yours");
		await wait();
		expect(states).toEqual([{ kind: "failed", message: "lease L1 is not yours", retry: false }]);
		expect(calls).toEqual([]);
	});

	test("a result that comes twice starts one stream", async () => {
		const { view, calls, kind } = setup();
		view.setVisible(true);
		view.start(START);
		view.start(START);
		await until(() => kind() === "live");
		expect(calls).toEqual(["open mount"]);
	});

	test("a host that drops result _meta gets asked for the pictures in the structured content", async () => {
		const { view, framesArgs, kind } = setup({ frames: [{ state: "live", count: 1, dropped: 0 }, live(1), live()] });
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "live");
		expect(framesArgs.slice(0, 2).map((a) => a.carrier)).toEqual(["meta", "structured"]);
		expect(framesArgs[1]?.since).toBe(0);
	});

	test("without a video decoder it asks for stills and says so", async () => {
		const still: FramesReply = {
			state: "live",
			count: 1,
			dropped: 0,
			pictures: { kind: "still", mime: "image/png", data: "AQID" },
		};
		const { view, states, framesArgs, shown, kind } = setup({ video: false, frames: [still] });
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "live");
		expect(states.at(-1)).toMatchObject({ kind: "live", stills: true });
		expect(framesArgs[0]?.stills).toBe(true);
		expect(shown[0]?.kind).toBe("still");
	});

	test("the player's keyframe request goes with the next poll, once", async () => {
		const { view, framesArgs, kind } = setup();
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "live");
		view.needKeyframe();
		await until(() => framesArgs.some((a) => a.needKey === true));
		await wait(10);
		expect(framesArgs.filter((a) => a.needKey === true)).toHaveLength(1);
	});
});

describe("picking a device", () => {
	const LIST: ViewStart = { kind: "list", token: "L", message: "" };

	test("lists, then opens the chosen device with its own token", async () => {
		const { view, calls, states, framesArgs, kind } = setup();
		view.setVisible(true);
		view.start(LIST);
		await until(() => kind() === "choosing");
		expect(states.at(-1)).toMatchObject({ devices: [{ name: "Pixel" }] });
		view.choose(0);
		await until(() => kind() === "live");
		expect(calls).toEqual(["list", "open take"]);
		expect(framesArgs[0]?.token).toBe("T2");
	});

	test("none: says so; the button looks again and opens the one that turned up", async () => {
		const { view, calls, states, kind } = setup({ lists: [[], [PIXEL]] });
		view.setVisible(true);
		view.start(LIST);
		await until(() => kind() === "no_device");
		view.act();
		await until(() => kind() === "live");
		expect(calls).toEqual(["list", "list", "open take"]);
		expect(kinds(states)).toEqual(["connecting", "no_device", "connecting", "live"]);
	});

	test("the first list never opens a device by itself: with one listed the user still picks", async () => {
		const { view, calls, kind } = setup();
		view.setVisible(true);
		view.start(LIST);
		await until(() => kind() === "choosing");
		await wait(10);
		expect(calls).toEqual(["list"]);
	});
});

describe("endings", () => {
	for (const [name, answer, expected] of [
		["superseded", { state: "superseded" }, { kind: "superseded" }],
		["the lease was released", { state: "lease_gone", reason: "released" }, { kind: "ended", reason: "released" }],
		["the lease ran out", { state: "lease_gone", reason: "expired" }, { kind: "ended", reason: "expired" }],
		["the stream failed", { state: "failed", message: "boom" }, { kind: "failed", message: "boom", retry: true }],
	] as const) {
		test(`${name}: says so and never restarts by itself, hidden and shown again included`, async () => {
			const { view, calls, states, kind } = setup({ frames: [live(1), answer] });
			view.setVisible(true);
			view.start(START);
			await until(() => kind() === expected.kind);
			expect(states.at(-1)).toMatchObject(expected);
			view.setVisible(false);
			await wait(20);
			view.setVisible(true);
			await wait(20);
			expect(calls).toEqual(["open mount"]);
			expect(states.at(-1)).toMatchObject(expected);
		});
	}

	test("superseded at the door shows the same state; the button takes the device", async () => {
		const { view, calls, kind } = setup({ open: [{ state: "superseded" }, OPEN] });
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "superseded");
		view.act();
		await until(() => kind() === "live");
		expect(calls).toEqual(["open mount", "open take"]);
	});

	test("an unknown token asks for device_view again and offers no button that cannot work", async () => {
		const { view, calls, kind } = setup({ open: [refused("VIEW_EXPIRED")] });
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "expired");
		view.act();
		await wait();
		expect(calls).toEqual(["open mount"]);
	});

	test("a lease that was gone before the view opened is ended", async () => {
		const { view, states, kind } = setup({ open: [refused("LEASE_GONE")] });
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "ended");
		expect(states.at(-1)).toMatchObject({ name: "iPhone" });
	});

	test("a failed open can be tried again", async () => {
		const { view, calls, kind } = setup({ open: [refused("SOURCE", "helper down"), OPEN] });
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "failed");
		view.act();
		await until(() => kind() === "live");
		expect(calls).toEqual(["open mount", "open take"]);
	});
});

describe("losing the stream", () => {
	test("NO_SESSION (the server was replaced, or the view idled) resumes, and yields when someone else came", async () => {
		const { view, calls, kind } = setup({
			open: [OPEN, OPEN, { state: "superseded" }],
			frames: [live(1), refused("NO_SESSION"), live(1), refused("NO_SESSION")],
		});
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "superseded");
		expect(calls).toEqual(["open mount", "open resume", "open resume"]);
	});

	test("a stream that never gives a picture is not reopened for ever", async () => {
		const { view, calls, kind } = setup({ frames: [refused("NO_SESSION")] });
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "failed");
		expect(calls.length).toBeLessThanOrEqual(4);
	});

	test("calls that throw are retried, then the view says the app stopped answering", async () => {
		const { view, kind, states } = setup({ frames: [live(1), new Error("timeout"), live(2), new Error("timeout")] });
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "failed");
		expect(states.at(-1)).toMatchObject({ retry: true });
		expect(kinds(states)).toEqual(["connecting", "live", "failed"]);
	});
});

test("tells the server when the phone is shown turned, and hands on which way its app draws itself", async () => {
	const drawn: string[] = [];
	const { view, framesArgs } = setup(
		{ frames: [live(1), { state: "live", count: 0, dropped: 0, drawn: "landscape" }, live()] },
		{ turned: () => true, onDrawn: (way) => drawn.push(way) }
	);
	view.setVisible(true);
	view.start(START);
	await until(() => drawn.length > 0);
	expect(drawn).toEqual(["landscape"]);
	expect(framesArgs[0]?.turned).toBe(true);
});

describe("visibility and input", () => {
	test("hidden for a moment changes nothing; hidden longer pauses the polling, and shown again plays on", async () => {
		const { view, calls, framesArgs, kind } = setup();
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "live");
		view.setVisible(false);
		view.setVisible(true);
		await wait(20);
		expect(kind()).toBe("live");
		view.setVisible(false);
		await until(() => kind() === "paused");
		const polls = framesArgs.length;
		await wait(20);
		expect(framesArgs.length).toBeLessThanOrEqual(polls + 1);
		view.setVisible(true);
		await until(() => kind() === "live");
		expect(calls).toEqual(["open mount"]);
	});

	test("input goes only while live", async () => {
		const { view, calls, kind } = setup({ frames: [live(1), live(), live(), live(), { state: "superseded" }] });
		view.setVisible(true);
		view.send({ type: "goHome" });
		view.start(START);
		await until(() => kind() === "live");
		view.send({ type: "goHome" });
		await until(() => kind() === "superseded");
		view.send({ type: "goHome" });
		await wait();
		expect(calls).toEqual(["open mount", "input goHome"]);
	});

	test("dispose closes the stream and nothing happens after it", async () => {
		const { view, calls, states, kind } = setup();
		view.setVisible(true);
		view.start(START);
		await until(() => kind() === "live");
		await view.dispose();
		const seen = states.length;
		view.act();
		view.setVisible(false);
		await wait(20);
		expect(calls.at(-1)).toBe("close");
		expect(states).toHaveLength(seen);
	});
});
