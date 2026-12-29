import { beforeEach, describe, expect, test } from "bun:test";
import { ok } from "@delacour/warden-types/result";
import type { TabInput } from "../protocol";
import { createDevices, type Devices, type DevicesDeps, type Workspace } from "./devices";
import type { AgentLease } from "./leases";
import type { SavedState } from "./saved-state";
import { lease, NOW } from "./testing";

/** A stand-in for warden, Orca and the plugin's storage. Orca shows one device per workspace. */
let world: {
	now: number;
	leases: AgentLease[] | "down" | "missing";
	attached: Map<string, string>;
	saved: SavedState | undefined;
	input: TabInput;
	refuse: { attach?: boolean; detach?: boolean; list?: boolean };
	/** Orca answers no attach; it finishes when the test says so. */
	slow: boolean;
	calls: string[];
	changes: number;
};
const A: Workspace = { id: "a", name: "App", path: "/w/a", host: undefined };
const B: Workspace = { id: "b", name: "Bee", path: "/w/b", host: undefined };
const sessions: Record<string, string[]> = { a: ["s1"], b: ["s2"] };
const refusal = { success: false as const, error: { code: "orca-failed" as const, message: "refused" } };

const deps: DevicesDeps = {
	now: () => world.now,
	workspaces: async () => ok([A, B]),
	sessionIds: async (id) => sessions[id] ?? [],
	realpath: (path) => path,
	listLeases: async () => {
		if (world.leases === "down") return { success: false, error: { code: "warden-failed", message: "locked" } };
		if (world.leases === "missing") return { success: false, error: { code: "no-warden" } };
		return ok(world.leases);
	},
	orca: {
		attach: async ({ deviceId, workspacePath }) => {
			world.calls.push(`attach ${deviceId} ${workspacePath}`);
			if (world.slow) return { ...refusal, unanswered: true };
			if (world.refuse.attach) return { ...refusal, unanswered: false };
			world.attached.set(workspacePath, deviceId);
			return ok(null);
		},
		detach: async ({ deviceId }) => {
			world.calls.push(`detach ${deviceId}`);
			if (world.refuse.detach) return refusal;
			for (const [path, id] of world.attached) if (id === deviceId) world.attached.delete(path);
			return ok(null);
		},
		attachedDevices: async (path) =>
			world.refuse.list ? refusal : ok([...(world.attached.has(path) ? [world.attached.get(path) ?? ""] : [])]),
	},
	readInput: async () => world.input,
	load: async () => world.saved,
	save: async (state) => {
		world.saved = structuredClone(state);
	},
	onChange: () => {
		world.changes += 1;
	},
	log: () => {},
};

let devices: Devices;
const open = (leaseId = "l_1", workspaceId = "a") => devices.open({ leaseId, workspaceId });
const snapshot = async (id = "a") => {
	const shot = await devices.snapshot(id);
	if (shot.kind !== "ready") throw new Error(`problem ${shot.problem.code}`);
	return shot;
};
const tabs = async (id = "a") => (await snapshot(id)).devices.map((device) => `${device.leaseId} ${device.tab.kind}`);

beforeEach(() => {
	world = {
		now: NOW,
		leases: [lease()],
		attached: new Map(),
		saved: undefined,
		input: "ready",
		refuse: {},
		slow: false,
		calls: [],
		changes: 0,
	};
	devices = createDevices(deps);
});

describe("snapshot", () => {
	test("lists the workspace's own devices and hides the rest", async () => {
		const other = lease({ leaseId: "l_2", deviceId: "UDID-2", owner: { kind: "session", sessionId: "s2" } });
		world.leases = [lease({ label: "checkout" }), other];
		expect(await snapshot()).toEqual({
			kind: "ready",
			workspaceId: "a",
			workspaceName: "App",
			ended: [],
			devices: [
				{
					leaseId: "l_1",
					name: "warden-iphone-17-1",
					platform: "ios",
					label: "checkout",
					matchedBy: "session",
					expiry: { kind: "at", at: NOW + 60_000 },
					tab: { kind: "closed" },
				},
			],
		});
	});

	test("says what is wrong", async () => {
		const problem = async (id: string | undefined, d = devices) => {
			const shot = await d.snapshot(id);
			return shot.kind === "problem" ? shot.problem : undefined;
		};
		expect(await problem(undefined)).toEqual({ code: "no-workspace" });
		expect(await problem("unknown")).toEqual({ code: "no-workspace" });
		world.leases = "missing";
		expect(await problem("a")).toEqual({ code: "no-warden" });
		world.leases = "down";
		expect(await problem("a")).toEqual({ code: "warden-failed", message: "locked" });
		const remote = createDevices({ ...deps, workspaces: async () => ok([{ ...A, host: "ssh:box" }]) });
		expect(await problem("a", remote)).toEqual({ code: "remote-workspace", host: "ssh:box" });
	});

	test("devices Orca's tab cannot show say why", async () => {
		world.leases = [lease({ host: "mini" }), lease({ leaseId: "l_2", physical: true })];
		expect((await snapshot()).devices.map((device) => device.tab)).toEqual([
			{ kind: "unsupported", reason: "other-machine" },
			{ kind: "unsupported", reason: "physical-iphone" },
		]);
	});
});

test("an open device keeps its card, and its Detach, when Orca stops reporting its agent", async () => {
	await open();
	sessions.a = [];
	try {
		expect((await snapshot()).devices).toMatchObject([
			{ leaseId: "l_1", matchedBy: "opened", tab: { kind: "open", input: "ready" } },
		]);
		expect(await tabs("b")).toEqual([]);
		expect((await devices.close({ leaseId: "l_1", workspaceId: "a" })).success).toBe(true);
		expect(await tabs()).toEqual([]);
	} finally {
		sessions.a = ["s1"];
	}
});

describe("open", () => {
	test("attaches the device to the workspace", async () => {
		expect(await open()).toEqual({ success: true, data: { input: "ready" } });
		expect(world.calls).toEqual(["attach UDID-1 /w/a"]);
		expect(await tabs()).toEqual(["l_1 open"]);
	});

	test("refuses, without calling Orca, anything not leased by this workspace", async () => {
		world.leases = [lease(), lease({ leaseId: "l_2", owner: { kind: "session", sessionId: "s2" } })];
		for (const [id, workspace] of [
			["l_2", "a"],
			["l_1", "b"],
			["l_gone", "a"],
			["l_1", "unknown"],
		]) {
			expect(await open(id, workspace)).toMatchObject({ error: { code: "not-leased-here" } });
		}
		world.leases = [lease({ host: "mini" })];
		expect(await open()).toMatchObject({ error: { code: "unsupported" } });
		world.leases = "down";
		expect(await open()).toMatchObject({ error: { code: "unavailable" } });
		expect(world.calls).toEqual([]);
	});

	test("another device replaces the one that was open", async () => {
		world.leases = [lease(), lease({ leaseId: "l_2", deviceId: "UDID-2" })];
		await open("l_1");
		await open("l_2");
		expect(await tabs()).toEqual(["l_1 closed", "l_2 open"]);
	});

	test("reports Device Hub, and asks again when opened again", async () => {
		world.input = "device-hub";
		expect(await open()).toEqual({ success: true, data: { input: "device-hub" } });
		expect((await snapshot()).devices[0]?.tab).toEqual({ kind: "open", input: "device-hub" });
		world.input = "ready";
		await open();
		expect((await snapshot()).devices[0]?.tab).toEqual({ kind: "open", input: "ready" });
	});

	test("a failed attach leaves nothing open and nothing to watch", async () => {
		world.refuse.attach = true;
		expect(await open()).toEqual(refusal);
		expect(await tabs()).toEqual(["l_1 closed"]);
		expect(devices.watching()).toBe(false);
	});

	test("an attach that finishes after the wait is still detached when its lease ends", async () => {
		world.slow = true;
		expect(await open()).toEqual(refusal);
		expect(await tabs()).toEqual(["l_1 closed"]);
		world.attached.set("/w/a", "UDID-1");
		world.now += 5_000;
		await devices.check();
		expect(await tabs()).toEqual(["l_1 open"]);
		world.leases = [];
		await devices.check();
		expect(world.attached.size).toBe(0);
	});

	test("a slow attach leaves the device it should replace watched, and the next one leaves the slow one watched", async () => {
		world.leases = [
			lease(),
			lease({ leaseId: "l_2", deviceId: "UDID-2" }),
			lease({ leaseId: "l_3", deviceId: "UDID-3" }),
		];
		await open("l_1");
		world.slow = true;
		await open("l_2");
		expect(await tabs()).toEqual(["l_1 open", "l_2 closed", "l_3 closed"]);
		world.slow = false;
		await open("l_3");
		expect(await tabs()).toEqual(["l_1 closed", "l_2 closed", "l_3 open"]);
		expect(world.saved?.open.map((device) => device.leaseId)).toEqual(["l_2", "l_3"]);
	});

	test("asked to, leaves the tab alone while Device Hub holds the input", async () => {
		const input = { leaseId: "l_1", workspaceId: "a", unlessHeld: true };
		world.input = "device-hub";
		expect(await devices.open(input)).toEqual({ success: true, data: { input: "device-hub", attached: false } });
		expect(world.calls).toEqual([]);
		expect(await tabs()).toEqual(["l_1 closed"]);
		world.input = "ready";
		expect(await devices.open(input)).toEqual({ success: true, data: { input: "ready" } });
		expect(await tabs()).toEqual(["l_1 open"]);
	});

	test("a refused attach whose outcome cannot be read stays watched", async () => {
		world.refuse = { attach: true, list: true };
		expect(await open()).toEqual(refusal);
		expect(devices.watching()).toBe(true);
	});

	test("is remembered before Orca is asked, so a crash while attaching still ends in a detach", async () => {
		const stuck = createDevices({ ...deps, orca: { ...deps.orca, attach: () => new Promise(() => {}) } });
		void stuck.open({ leaseId: "l_1", workspaceId: "a" });
		await Bun.sleep(1);
		expect(world.saved?.open).toMatchObject([{ leaseId: "l_1", deviceId: "UDID-1" }]);
	});
});

describe("close", () => {
	test("detaches", async () => {
		await open();
		expect(await devices.close({ leaseId: "l_1", workspaceId: "a" })).toEqual({ success: true, data: null });
		expect(world.attached.size).toBe(0);
		expect(await snapshot()).toMatchObject({ devices: [{ tab: { kind: "closed" } }], ended: [] });
	});

	test("cannot reach another workspace's device", async () => {
		await open();
		expect(await devices.close({ leaseId: "l_1", workspaceId: "b" })).toMatchObject({
			error: { code: "not-leased-here" },
		});
		expect(world.attached.size).toBe(1);
	});
});

describe("when the lease ends", () => {
	const ended = async () => (await snapshot()).ended.map((device) => `${device.reason} ${device.detach}`);

	test("released: the device is detached and the panel told", async () => {
		await open();
		const before = world.changes;
		world.leases = [];
		await devices.check();
		expect(world.attached.size).toBe(0);
		expect(await ended()).toEqual(["released done"]);
		expect(world.changes).toBeGreaterThan(before);
		expect(devices.watching()).toBe(false);
	});

	test("nothing is detached while it lives, and a lease that was never opened ends silently", async () => {
		await open();
		await devices.check();
		expect(world.attached.size).toBe(1);
		await devices.close({ leaseId: "l_1", workspaceId: "a" });
		world.leases = [];
		await devices.check();
		expect(await ended()).toEqual([]);
	});

	test("expired: past the last known end", async () => {
		await open();
		world.now = NOW + 60_001;
		world.leases = [];
		await devices.check();
		expect(await ended()).toEqual(["expired done"]);
	});

	test("reassigned: detached before the new holder's own tab opens, which then stays", async () => {
		await open();
		world.leases = [lease({ leaseId: "l_9", owner: { kind: "session", sessionId: "s2" } })];
		expect((await open("l_9", "b")).success).toBe(true);
		expect(world.calls).toEqual(["attach UDID-1 /w/a", "detach UDID-1", "attach UDID-1 /w/b"]);
		await devices.check();
		expect([...world.attached]).toEqual([["/w/b", "UDID-1"]]);
		expect(await ended()).toEqual(["reassigned done"]);
	});

	test("a device the person already closed in Orca is not detached from anyone else", async () => {
		await open();
		world.attached.clear();
		world.leases = [];
		await devices.check();
		expect(world.calls).toEqual(["attach UDID-1 /w/a"]);
		expect(await ended()).toEqual(["released done"]);
	});

	test("after a worker restart the leftover is still detached", async () => {
		await open();
		world.leases = [];
		devices = createDevices(deps);
		await devices.check();
		expect(world.attached.size).toBe(0);
		expect(await ended()).toEqual(["released done"]);
	});

	test("a refused detach is shown as pending and tried again", async () => {
		await open();
		world.leases = [];
		world.refuse.detach = true;
		await devices.check();
		expect(await ended()).toEqual(["released pending"]);
		expect(devices.watching()).toBe(true);
		world.refuse.detach = false;
		await devices.check();
		expect(await ended()).toEqual(["released done"]);
	});

	test("while a detach is pending the device cannot be opened elsewhere, which the retry would cut off", async () => {
		await open();
		world.refuse.detach = true;
		world.leases = [lease({ leaseId: "l_9", owner: { kind: "session", sessionId: "s2" } })];
		expect(await open("l_9", "b")).toMatchObject({ error: { code: "unavailable" } });
		expect(world.calls.filter((call) => call.startsWith("attach"))).toHaveLength(1);
	});

	test("warden failing twice changes nothing; the third time the device is detached", async () => {
		await open();
		world.leases = "down";
		await devices.check();
		await devices.check();
		expect(world.attached.size).toBe(1);
		await devices.check();
		expect(world.attached.size).toBe(0);
		world.leases = [];
		expect(await ended()).toEqual(["unknown done"]);
	});

	test("one good answer resets the failure count", async () => {
		await open();
		for (const leases of ["down", "down", [lease()], "down", "down"] as const) {
			world.leases = leases === "down" ? leases : [...leases];
			await devices.check();
		}
		expect(world.attached.size).toBe(1);
	});

	test("the note goes away after a while, or when the device is leased and opened again", async () => {
		await open();
		world.leases = [];
		await devices.check();
		world.now += 10 * 60_000 + 1;
		expect(await ended()).toEqual([]);
	});
});

test("a tab the person closed in Orca shows as closed, and its lease is still watched", async () => {
	await open();
	world.attached.clear();
	world.now += 5_000;
	await devices.check();
	expect(await tabs()).toEqual(["l_1 closed"]);
	expect(devices.watching()).toBe(true);
});

test("overlapping checks run one at a time", async () => {
	await open();
	world.leases = [];
	await Promise.all([devices.check(), devices.check(), devices.check()]);
	expect(world.calls.filter((call) => call.startsWith("detach"))).toHaveLength(1);
});

test("a worker that is stopped detaches what it opened, since nobody would watch the lease", async () => {
	await open();
	await devices.letGo();
	expect(world.attached.size).toBe(0);
	const next = createDevices(deps);
	await next.check();
	expect(await next.snapshot("a")).toMatchObject({ devices: [{ tab: { kind: "closed" } }], ended: [] });
});

test("whether taps reach an open device follows Device Hub, also after a worker died while opening", async () => {
	await open();
	const input = async (from: Devices) => {
		const shot = await from.snapshot("a");
		return shot.kind === "ready" ? shot.devices[0]?.tab : undefined;
	};
	world.input = "device-hub";
	const next = createDevices(deps);
	await next.check();
	expect(await input(next)).toEqual({ kind: "open", input: "device-hub" });
	world.input = "ready";
	world.now += 5_000;
	await next.check();
	expect(await input(next)).toEqual({ kind: "open", input: "ready" });
});
