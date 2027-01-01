import { afterEach, expect, jest, test } from "bun:test";
import type { StreamIn, StreamOut } from "@delacour/warden-embed/protocol";
import { ok } from "@delacour/warden-types/result";
import type { FramesPost, LiveOpenInput } from "../../live-protocol";
import type { DeviceInput } from "../../protocol";
import type { AgentLease } from "../leases";
import type { MatchedLease } from "../match";
import { lease as agentLease } from "../testing";
import type { StreamHandlers } from "./stream-process";
import { type Asker, createLiveViews, type LiveViewsDeps } from "./views";

type Child = {
	argv: readonly string[];
	env: Record<string, string | undefined>;
	on: StreamHandlers;
	heard: StreamIn[];
	closed: boolean;
};
const HELLO: StreamOut = { t: "hello", v: 1, platform: "ios", name: "phone", width: 402, height: 874, watch: false };
const matched = (over: Partial<AgentLease> = {}): MatchedLease => ({ ...agentLease(over), matchedBy: "session" });
const INPUT: LiveOpenInput = { workspaceId: "w1", leaseId: "l_1", viewId: "v1" };
const settle = async () => {
	for (let turn = 0; turn < 12; turn++) await Promise.resolve();
};

afterEach(() => {
	jest.useRealTimers();
});

function setup(over: Partial<LiveViewsDeps> = {}) {
	jest.useFakeTimers();
	const children: Child[] = [];
	const posts: { panel: string; post: FramesPost }[] = [];
	const shapes: string[] = [];
	const shown: DeviceInput[] = [];
	const views = createLiveViews({
		leaseFor: async () => ok({ lease: matched() }),
		warden: async () => ok({ argv: ["/bin/warden"], version: "1" }),
		env: () => ({ PATH: "/usr/bin" }),
		openStream: (argv, env, on) => {
			const child: Child = { argv, env, on, heard: [], closed: false };
			children.push(child);
			return {
				write: (message) => void child.heard.push(message),
				close: async () => {
					child.closed = true;
				},
			};
		},
		readShape: async (deviceId) => {
			shapes.push(deviceId);
			return "landscape";
		},
		onShown: (device) => void shown.push(device),
		post: (panel, post) => posts.push({ panel, post }),
		now: Date.now,
		setTimer: (run, ms) => setTimeout(run, ms),
		clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
		...over,
	});
	const asker = (panel = "p1") => {
		const page = new AbortController();
		return { page, asker: { panel, signal: page.signal } satisfies Asker };
	};
	const child = (index = 0): Child => {
		const found = children[index];
		if (!found) throw new Error(`no stream ${index}`);
		return found;
	};
	/** An open view in panel `p1`. */
	const opened = async (input = INPUT, who = asker().asker) => {
		const answer = views.open(input, who);
		await settle();
		child(children.length - 1).on.message(HELLO);
		expect(await answer).toEqual(ok({ name: "phone", platform: "ios", screen: { width: 402, height: 874 } }));
		return who;
	};
	return { views, children, child, posts, shapes, shown, asker, opened };
}

test("an agent's lease is streamed as its session, a folder's as a borrow; the page decides neither", async () => {
	const session = setup();
	await session.opened();
	expect(session.child().argv).toEqual(["/bin/warden", "stream", "l_1"]);
	expect(session.child().env.WARDEN_SESSION_ID).toBe("s1");

	const folder = setup({ leaseFor: async () => ok({ lease: matched({ owner: { kind: "folder", cwd: "/w" } }) }) });
	await folder.opened();
	expect(folder.child().argv).toEqual(["/bin/warden", "stream", "l_1", "--force"]);
	expect(folder.child().env).not.toHaveProperty("WARDEN_SESSION_ID");
});

test("no stream starts for a lease the workspace does not have, one elsewhere, or one nobody can be named for", async () => {
	const cases: [LiveViewsDeps["leaseFor"], string][] = [
		[async () => ({ success: false, error: { code: "not-leased-here", message: "no" } }), "not-leased-here"],
		[async () => ({ success: false, error: { code: "unavailable", message: "no" } }), "failed"],
		[async () => ok({ lease: matched({ host: "mini" }) }), "unsupported"],
		[async () => ok({ lease: matched({ owner: { kind: "other" } }) }), "not-leased-here"],
	];
	for (const [leaseFor, code] of cases) {
		const { views, children, asker } = setup({ leaseFor });
		expect(await views.open(INPUT, asker().asker)).toMatchObject({ success: false, error: { code } });
		expect(children).toHaveLength(0);
	}
});

test("a warden without the command or its flag needs an update; any other silent exit is a failure", async () => {
	const said: [string, string][] = [
		["error: unknown command 'stream'\n(add --help for usage)", "update-needed"],
		["error: unknown option '--force'", "update-needed"],
		["segmentation fault", "failed"],
	];
	for (const [stderr, code] of said) {
		const { views, child, asker } = setup();
		const answer = views.open(INPUT, asker().asker);
		await settle();
		child().on.exit(stderr);
		expect(await answer).toMatchObject({ success: false, error: { code } });
	}
});

test("a refusal by warden is passed on, and one about the lease reads the same as the panel's own", async () => {
	for (const [code, expected] of [
		["NOT_OWNER", "failed"],
		["LEASE_GONE", "not-leased-here"],
		["UNSUPPORTED", "unsupported"],
	] as const) {
		const { views, child, asker } = setup();
		const answer = views.open(INPUT, asker().asker);
		await settle();
		child().on.message({ t: "error", code, message: "why" });
		expect(await answer).toMatchObject({ success: false, error: { code: expected } });
		expect(child().closed).toBe(true);
	}
});

test("pictures go to the page that opened the view and to no other", async () => {
	const { opened, child, posts } = setup();
	await opened();
	child().on.message({ t: "au", seq: 1, key: true, ptsUs: 0, codec: "avc1.64001f", data: "AAAA" });
	jest.advanceTimersByTime(100);
	expect(posts.every(({ panel }) => panel === "p1")).toBe(true);
	expect(posts.flatMap(({ post }) => post.units)).toEqual([
		{ seq: 1, key: true, ptsUs: 0, codec: "avc1.64001f", data: "AAAA" },
	]);
});

test("a view lives while it is held, and ends 2 s after the page stops asking", async () => {
	const { views, opened, child } = setup();
	const who = await opened();
	for (let turn = 0; turn < 3; turn++) {
		const held = views.hold("v1", who);
		jest.advanceTimersByTime(4_000);
		expect(await held).toEqual({ kind: "live" });
		jest.advanceTimersByTime(1_500);
	}
	expect(child().closed).toBe(false);
	jest.advanceTimersByTime(600);
	expect(child().closed).toBe(true);
	expect(await views.hold("v1", who)).toEqual({ kind: "closed" });
});

test("a page Orca closed ends its stream at once, held or still opening", async () => {
	const held = setup();
	const { page, asker } = held.asker();
	await held.opened(INPUT, asker);
	void held.views.hold("v1", asker);
	page.abort();
	expect(held.child().closed).toBe(true);

	const opening = setup();
	const other = opening.asker();
	const answer = opening.views.open(INPUT, other.asker);
	await settle();
	other.page.abort();
	expect(await answer).toMatchObject({ success: false });
	expect(opening.child().closed).toBe(true);
});

test("a lease only tied to the workspace by an old start or an open tab is not streamed under its owner's name", async () => {
	for (const matchedBy of ["started", "opened"] as const) {
		const { views, children, asker } = setup({ leaseFor: async () => ok({ lease: { ...matched(), matchedBy } }) });
		expect(await views.open(INPUT, asker().asker)).toMatchObject({ error: { code: "not-leased-here" } });
		expect(children).toHaveLength(0);
	}
});

test("the end of the stream answers the hold under way, or the next one", async () => {
	const ends = [
		[
			{ t: "end", reason: "lease-released" },
			{ kind: "lease-over", reason: "released" },
		],
		[{ t: "end", reason: "superseded" }, { kind: "superseded" }],
		[
			{ t: "end", reason: "source-failed", message: "gone" },
			{ kind: "failed", message: expect.stringContaining("shutting down, or another viewer") },
		],
	] as const;
	for (const [message, expected] of ends) {
		const waiting = setup();
		const who = await waiting.opened();
		const held = waiting.views.hold("v1", who);
		waiting.child().on.message(message);
		expect(await held).toEqual(expected);

		const late = setup();
		const other = await late.opened();
		late.child().on.message(message);
		expect(await late.views.hold("v1", other)).toEqual(expected);
	}
	const crashed = setup();
	const who = await crashed.opened();
	crashed.child().on.exit("boom");
	expect(await crashed.views.hold("v1", who)).toEqual({ kind: "failed", message: "boom" });
});

test("another view in the same panel replaces the first; other panels keep theirs and cannot touch it", async () => {
	const { views, opened, children, child, asker } = setup();
	const first = await opened();
	await opened({ ...INPUT, viewId: "v2" }, asker("p2").asker);
	expect(child(0).closed).toBe(false);
	views.close("v2", first);
	views.input("v2", [{ type: "goHome" }], first);
	expect(await views.hold("v2", first)).toEqual({ kind: "closed" });
	expect(child(1)).toMatchObject({ closed: false, heard: [] });
	await opened({ ...INPUT, viewId: "v3" }, first);
	expect(child(0).closed).toBe(true);
	expect(children).toHaveLength(3);
});

test("the app's shape is read at open, after a turn and before a touch when old: never on a timer", async () => {
	const { views, opened, shapes, posts } = setup();
	const who = await opened();
	await settle();
	expect(shapes).toEqual(["UDID-1"]);
	expect(posts.at(-1)?.post.drawn).toBe("landscape");
	const tap = [{ type: "touch", phase: "down", x: 1, y: 1 } as const];
	views.input("v1", tap, who);
	expect(shapes).toHaveLength(1);
	const held = views.hold("v1", who);
	jest.advanceTimersByTime(3_500);
	expect(shapes).toHaveLength(1);
	views.input("v1", tap, who);
	expect(shapes).toHaveLength(2);
	await settle();
	views.input("v1", [{ type: "orientation", orientation: "landscape" }], who);
	expect(shapes).toHaveLength(2);
	jest.advanceTimersByTime(1_000);
	expect(shapes).toHaveLength(3);
	await held;
});

test("a view closed or replaced while its lease is looked up never starts a stream", async () => {
	const looks: (() => void)[] = [];
	const { views, children, asker } = setup({
		leaseFor: () => new Promise((resolve) => looks.push(() => resolve(ok({ lease: matched() })))),
	});
	const { asker: who } = asker();
	const closed = views.open(INPUT, who);
	await settle();
	views.close("v1", who);
	looks[0]?.();
	expect(await closed).toMatchObject({ success: false });
	const replaced = views.open({ ...INPUT, viewId: "v2" }, who);
	void views.open({ ...INPUT, viewId: "v3" }, who);
	await settle();
	looks[1]?.();
	expect(await replaced).toMatchObject({ success: false });
	expect(children).toHaveLength(0);
	looks[2]?.();
	await settle();
	expect(children).toHaveLength(1);
});

test("stopping the worker closes every stream and starts none", async () => {
	const { views, opened, child, asker, children } = setup();
	await opened();
	await views.stop();
	expect(child().closed).toBe(true);
	expect(await views.open({ ...INPUT, viewId: "v9" }, asker().asker)).toMatchObject({ success: false });
	expect(children).toHaveLength(1);
});

test("a view counts as shown from its first word until it ends, for the lease that was looked up", async () => {
	const { views, asker, child, shown } = setup();
	const { asker: who } = asker();
	expect(views.viewing()).toEqual([]);
	const answer = views.open(INPUT, who);
	await settle();
	const since = Date.now();
	const device = { workspaceId: "w1", leaseId: "l_1" };
	expect(views.viewing()).toEqual([{ ...device, since, shown: false }]);
	expect(shown).toEqual([]);
	child().on.message(HELLO);
	await answer;
	expect(views.viewing()).toEqual([{ ...device, since, shown: true }]);
	expect(shown).toEqual([device]);
	child().on.message({ t: "end", reason: "superseded" });
	expect(views.viewing()).toEqual([]);
});

test("a view nobody looks at any more, or that never came up, is not shown", async () => {
	const lapsed = setup();
	await lapsed.opened();
	jest.advanceTimersByTime(2_100);
	expect(lapsed.views.viewing()).toEqual([]);

	const refused = setup();
	const answer = refused.views.open(INPUT, refused.asker().asker);
	await settle();
	refused.child().on.exit("error: unknown command 'stream'");
	await answer;
	expect(refused.views.viewing()).toEqual([]);
	expect(refused.shown).toEqual([]);
});
