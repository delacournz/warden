import { describe, expect, test } from "bun:test";
import type { GoldenInventory, GoldenModel } from "@delacour/warden-core/golden/golden-inventory";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { createGoldenBuilder, goldenReason } from "./golden-builder";
import { decodeControl, encodeControl, GOLDEN_LIST_MAX, type GoldenState, type RelayControl } from "./relay-protocol";

const model = (profile: string, name = "iPhone 17"): GoldenModel => ({ profile, name, os: "26.5" });
const flush = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve();
};

function setup(over: { created?: string[]; models?: GoldenModel[] } = {}) {
	const sent: GoldenState[] = [];
	const logs: string[] = [];
	const started: string[] = [];
	const naps: Array<() => void> = [];
	const pending = new Map<string, (result: Result<unknown>) => void>();
	const here: GoldenInventory = {
		models: over.models ?? [model("iphone-17"), model("iphone-air", "iPhone Air")],
		created: over.created ?? [],
	};
	const world = { paused: false, updateReady: false, unreadable: false, logBroken: false, abandoned: 0 };
	const builder = createGoldenBuilder({
		inventory: async () => (world.unreadable ? err("simctl broke") : ok({ ...here, created: [...here.created] })),
		build: (profile) => {
			started.push(profile);
			return new Promise((resolve) => pending.set(profile, resolve));
		},
		abandon: async () => {
			world.abandoned += 1;
		},
		paused: () => world.paused,
		updateReady: () => world.updateReady,
		sleep: () => new Promise((resolve) => naps.push(resolve)),
		log: (line) => {
			if (world.logBroken) throw new Error("disk full");
			logs.push(line);
		},
	});
	const send = (frame: RelayControl) => {
		if (frame.t === "golden-state") sent.push(frame);
	};
	const finish = async (profile: string, result: Result<unknown> = ok(undefined)) => {
		if (result.success) here.created.push(profile);
		pending.get(profile)?.(result);
		await flush();
	};
	const states = () => Object.fromEntries((sent.at(-1)?.goldens ?? []).map((g) => [g.profile, g.reason ?? g.state]));
	return { builder, send, sent, logs, started, naps, world, finish, states };
}

describe("golden builder", () => {
	test("says nothing until the relay asks: an older one does not know the frame", async () => {
		const s = setup();
		s.builder.connected(s.send);
		s.builder.build("iphone-17");
		await flush();
		expect(s.sent).toEqual([]);
		s.builder.list();
		await flush();
		expect(s.states()).toEqual({ "iphone-17": "creating" });
	});

	test("lists what is here and what can be built", async () => {
		const s = setup({ created: ["iphone-17"] });
		s.builder.connected(s.send);
		s.builder.list();
		await flush();
		expect(s.states()).toEqual({ "iphone-17": "created" });
		expect(s.sent.at(-1)?.models.map((m) => m.profile)).toEqual(["iphone-17", "iphone-air"]);
	});

	test("builds one at a time, and reports each step", async () => {
		const s = setup();
		s.builder.connected(s.send);
		s.builder.list();
		await flush();
		s.builder.build("iphone-17");
		s.builder.build("iphone-air");
		s.builder.build("iphone-air");
		await flush();
		expect(s.started).toEqual(["iphone-17"]);
		expect(s.states()).toEqual({ "iphone-17": "creating", "iphone-air": "waiting" });
		await s.finish("iphone-17");
		expect(s.started).toEqual(["iphone-17", "iphone-air"]);
		expect(s.states()).toEqual({ "iphone-17": "created", "iphone-air": "creating" });
		await s.finish("iphone-air");
		expect(s.states()).toEqual({ "iphone-17": "created", "iphone-air": "created" });
	});

	test("one that is there is not built again", async () => {
		const s = setup({ created: ["iphone-17"] });
		s.builder.connected(s.send);
		s.builder.list();
		s.builder.build("iphone-17");
		await flush();
		expect(s.started).toEqual([]);
		expect(s.states()).toEqual({ "iphone-17": "created" });
	});

	test("a model this machine cannot make is never built", async () => {
		const s = setup();
		s.builder.connected(s.send);
		s.builder.list();
		s.builder.build("iphone-99");
		await flush();
		expect(s.started).toEqual([]);
		expect(s.states()).toEqual({ "iphone-99": "unsupported" });
	});

	test("a failure is a fixed word to the relay and the whole error in the log; asking again tries again", async () => {
		const s = setup();
		s.builder.connected(s.send);
		s.builder.list();
		s.builder.build("iphone-17");
		await flush();
		await s.finish("iphone-17", err("create /Users/me/x: No space left on device"));
		expect(s.states()).toEqual({ "iphone-17": "disk-full" });
		expect(JSON.stringify(s.sent)).not.toContain("/Users");
		expect(s.logs.join("\n")).toContain("No space left on device");
		s.builder.build("iphone-17");
		await flush();
		expect(s.started).toEqual(["iphone-17", "iphone-17"]);
		expect(s.states()).toEqual({ "iphone-17": "creating" });
	});

	test("a build outlives the connection, and the next one hears of it once it asks", async () => {
		const s = setup();
		s.builder.connected(s.send);
		s.builder.list();
		s.builder.build("iphone-17");
		await flush();
		const before = s.sent.length;
		s.builder.disconnected();
		await s.finish("iphone-17");
		expect(s.sent).toHaveLength(before);
		s.builder.connected(s.send);
		await flush();
		expect(s.sent).toHaveLength(before);
		s.builder.list();
		await flush();
		expect(s.states()).toEqual({ "iphone-17": "created" });
	});

	test("a throw on the way fails that build only", async () => {
		const s = setup();
		s.builder.connected(s.send);
		s.builder.list();
		s.world.logBroken = true;
		s.builder.build("iphone-17");
		await flush();
		expect(s.states()).toEqual({ "iphone-17": "build" });
		s.world.logBroken = false;
		s.builder.build("iphone-air");
		await flush();
		expect(s.states()).toEqual({ "iphone-17": "build", "iphone-air": "creating" });
	});

	test("busy from before it reads what is here until the build ends, so an update cannot begin in between", async () => {
		const s = setup();
		s.builder.connected(s.send);
		expect(s.builder.busy()).toBe(false);
		s.builder.build("iphone-17");
		expect(s.builder.busy()).toBe(true);
		await flush();
		expect(s.builder.busy()).toBe(true);
		await s.finish("iphone-17");
		expect(s.builder.busy()).toBe(false);
	});

	test("stopping cleans up the build going on and begins no other", async () => {
		const s = setup();
		await s.builder.stop();
		expect(s.world.abandoned).toBe(0);
		s.builder.build("iphone-17");
		s.builder.build("iphone-air");
		await flush();
		await s.builder.stop();
		expect(s.world.abandoned).toBe(1);
		await s.finish("iphone-17", err("the device is gone"));
		expect(s.started).toEqual(["iphone-17"]);
	});

	test("waits while warden is being replaced", async () => {
		const s = setup();
		s.world.paused = true;
		s.builder.connected(s.send);
		s.builder.list();
		s.builder.build("iphone-17");
		await flush();
		expect(s.started).toEqual([]);
		expect(s.builder.busy()).toBe(false);
		expect(s.states()).toEqual({ "iphone-17": "waiting" });
		s.world.paused = false;
		s.naps.shift()?.();
		await flush();
		expect(s.started).toEqual(["iphone-17"]);
	});

	test("an update that waits only for the builds goes before the next one, not after the whole queue", async () => {
		const s = setup();
		s.builder.connected(s.send);
		s.builder.list();
		s.builder.build("iphone-17");
		s.builder.build("iphone-air");
		s.world.updateReady = true;
		await flush();
		expect(s.states()).toEqual({ "iphone-17": "creating", "iphone-air": "waiting" });
		await s.finish("iphone-17");
		expect(s.builder.busy()).toBe(false);
		expect(s.started).toEqual(["iphone-17"]);
		expect(s.states()).toEqual({ "iphone-17": "created", "iphone-air": "waiting" });
		// the install failed, say: the queue goes on
		s.world.updateReady = false;
		s.naps.shift()?.();
		await flush();
		expect(s.started).toEqual(["iphone-17", "iphone-air"]);
	});

	test("goldens that cannot be read: nothing is sent, and a build asked for fails", async () => {
		const s = setup();
		s.world.unreadable = true;
		s.builder.connected(s.send);
		s.builder.list();
		s.builder.build("iphone-17");
		await flush();
		expect(s.started).toEqual([]);
		expect(s.sent).toEqual([]);
		expect(s.logs.join("\n")).toContain("simctl broke");
		s.world.unreadable = false;
		s.builder.list();
		await flush();
		expect(s.states()).toEqual({ "iphone-17": "build" });
	});

	test("what it sends always decodes: odd names are left out and lists are cut", async () => {
		const many = Array.from({ length: GOLDEN_LIST_MAX + 5 }, (_, i) => model(`iphone-${i}`, `iPhone ${i}`));
		const s = setup({ models: [model("iphone-x", "iPhone Xʀ"), ...many] });
		s.builder.connected(s.send);
		s.builder.list();
		for (let i = 0; i < GOLDEN_LIST_MAX + 5; i++) s.builder.build(`ipad-${i}`);
		await flush();
		for (let i = 0; i < GOLDEN_LIST_MAX * 2; i++) await flush();
		const last = s.sent.at(-1);
		expect(last?.models).toHaveLength(GOLDEN_LIST_MAX);
		expect(last?.models.some((m) => m.profile === "iphone-x")).toBe(false);
		expect(last?.goldens.length).toBeLessThanOrEqual(GOLDEN_LIST_MAX);
		expect(last && decodeControl(encodeControl(last))).toEqual(last);
	});
});

describe("goldenReason", () => {
	test.each([
		["`xcrun simctl boot X` did not finish within 300s", "timeout"],
		["X: data migration did not finish in 15 min", "timeout"],
		["write failed: No space left on device", "disk-full"],
		["Invalid device type", "build"],
	] as const)("%s", (error, reason) => expect(goldenReason(error)).toBe(reason));
});
