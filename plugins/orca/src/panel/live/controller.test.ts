import { expect, test } from "bun:test";
import type { LiveHold, LiveOpenResult } from "../../live-protocol";
import type { JsonValue } from "../../orca-api";
import { createLiveController, type LiveState } from "./controller";

const TARGET = { workspaceId: "w1", leaseId: "l_1", name: "phone" };
const DEVICE = { name: "phone", platform: "ios", screen: { width: 402, height: 874 } } as const;
const settle = () => Bun.sleep(2);

function setup() {
	const world: { visible: boolean; open: LiveOpenResult | Error } = {
		visible: true,
		open: { success: true, data: DEVICE },
	};
	const calls: { name: string; input: JsonValue }[] = [];
	const holds: ((answer: LiveHold | Error) => void)[] = [];
	const states: LiveState[] = [];
	const units: [number[], boolean][] = [];
	const refused: string[] = [];
	const waits: number[] = [];
	let ids = 0;
	const live = createLiveController({
		request: async (name, input) => {
			calls.push({ name, input });
			if (name === "live.hold") {
				return new Promise((resolve, reject) => {
					holds.push((answer) => (answer instanceof Error ? reject(answer) : resolve(answer)));
				});
			}
			if (name !== "live.open") return null;
			if (world.open instanceof Error) throw world.open;
			return world.open;
		},
		visible: () => world.visible,
		sleep: async (ms) => void waits.push(ms),
		newId: () => `v${++ids}`,
		onState: (state) => states.push(state),
		onUnits: (list, fresh) => units.push([list.map(({ seq }) => seq), fresh]),
		onDrawn: () => undefined,
		onRefused: (message) => refused.push(message),
	});
	const answer = async (hold: LiveHold | Error) => {
		holds.shift()?.(hold);
		await settle();
	};
	const names = () => calls.map(({ name }) => name);
	const kind = () => states.at(-1)?.kind;
	return { live, world, calls, names, holds, answer, states, kind, units, refused, waits };
}
const unit = (seq: number) => ({ seq, key: seq === 1, ptsUs: 0, data: "AAAA" });

test("a click shows connecting, then the device, held again and again", async () => {
	const { live, states, answer, holds, names } = setup();
	live.start(TARGET);
	expect(states).toEqual([{ kind: "connecting", target: TARGET }]);
	await settle();
	expect(states.at(-1)).toEqual({ kind: "live", target: TARGET, device: DEVICE });
	await answer({ kind: "live" });
	expect(holds).toHaveLength(1);
	expect(names()).toEqual(["live.open", "live.hold", "live.hold"]);
});

test("each end has its own state, and none starts a stream until the user asks", async () => {
	const ends: [LiveHold, Partial<LiveState>][] = [
		[{ kind: "superseded" }, { kind: "superseded" }],
		[
			{ kind: "lease-over", reason: "released" },
			{ kind: "ended", reason: "released" },
		],
		[
			{ kind: "failed", message: "gone" },
			{ kind: "failed", message: "gone" },
		],
		[{ kind: "closed" }, { kind: "failed", retry: true }],
	];
	for (const [end, state] of ends) {
		const { live, states, answer, names, kind } = setup();
		live.start(TARGET);
		await settle();
		await answer(end);
		expect(states.at(-1)).toMatchObject(state);
		expect(names().filter((name) => name === "live.open")).toHaveLength(1);
		live.again();
		await settle();
		expect(kind()).toBe("live");
	}
});

test("a refused open says which: not leased, an old warden, a device it cannot show, a failure", async () => {
	for (const [code, state] of [
		["not-leased-here", { kind: "ended", reason: "not-leased" }],
		["update-needed", { kind: "update-needed" }],
		["unsupported", { kind: "failed", retry: false }],
		["failed", { kind: "failed", retry: true }],
	] as const) {
		const { live, world, states } = setup();
		world.open = { success: false, error: { code, message: "why" } };
		live.start(TARGET);
		await settle();
		expect(states.at(-1)).toMatchObject(state);
	}
	const { live, world, states } = setup();
	world.open = new Error("no worker");
	live.start(TARGET);
	await settle();
	expect(states.at(-1)).toMatchObject({ kind: "failed", message: "no worker" });
});

test("a page out of sight lets the stream go and stays paused when it is back", async () => {
	const { live, world, answer, kind, calls, names } = setup();
	live.start(TARGET);
	await settle();
	world.visible = false;
	await answer({ kind: "live" });
	expect(kind()).toBe("paused");
	expect(calls.at(-1)).toEqual({ name: "live.close", input: { viewId: "v1" } });
	world.visible = true;
	await settle();
	expect(names().filter((name) => name === "live.open")).toHaveLength(1);
});

test("a page that says it went out of sight lets the stream go at once, not after the hold under way", async () => {
	const { live, world, kind, calls } = setup();
	live.look();
	live.start(TARGET);
	await settle();
	live.look();
	expect(kind()).toBe("live");
	world.visible = false;
	live.look();
	expect(kind()).toBe("paused");
	expect(calls.at(-1)).toEqual({ name: "live.close", input: { viewId: "v1" } });
});

test("a hold refused for the rate is asked again, any other failure ends the view", async () => {
	const { live, answer, kind, waits } = setup();
	live.start(TARGET);
	await settle();
	await answer(Object.assign(new Error("too many"), { code: "rate_limited", retryAfterMs: 300 }));
	expect(waits).toEqual([300]);
	expect(kind()).toBe("live");
	await answer(new Error("the worker stopped"));
	expect(kind()).toBe("failed");
});

test("a view that stopped says so once its lease is gone; a running one hears that from its stream", async () => {
	const { live, answer, states, kind } = setup();
	live.start(TARGET);
	await settle();
	live.leased([]);
	expect(kind()).toBe("live");
	await answer({ kind: "failed", message: "the device went away" });
	live.leased(["l_1", "l_2"]);
	expect([kind(), live.broken()]).toEqual(["failed", true]);
	live.leased(["l_2"]);
	expect(states.at(-1)).toEqual({ kind: "ended", target: TARGET, reason: "not-leased" });
	expect(live.broken()).toBe(false);
});

test("only the current stream's pictures are shown, and the first of a stream start a new player", async () => {
	const { live, units, refused } = setup();
	live.start(TARGET);
	live.frames({ viewId: "v1", units: [unit(1)] });
	live.frames({ viewId: "v1", units: [unit(2)], refused: "no home button" });
	live.again();
	live.frames({ viewId: "v1", units: [unit(3)] });
	live.frames({ viewId: "v2", units: [unit(1)] });
	await settle();
	expect(units).toEqual([
		[[1], true],
		[[2], false],
		[[1], true],
	]);
	expect(refused).toEqual(["no home button"]);
});

test("going back closes the stream, also one still opening, and nothing is sent after", async () => {
	const { live, kind, calls, names } = setup();
	live.start(TARGET);
	live.stop();
	await settle();
	expect(kind()).toBe("off");
	live.send({ type: "goHome" });
	expect(calls.at(-1)).toEqual({ name: "live.close", input: { viewId: "v1" } });
	expect(names()).not.toContain("live.hold");
});
