import { beforeEach, describe, expect, test } from "bun:test";
import { ok, type Result } from "@delacour/warden-types/result";
import type { LiveOffer } from "../live-protocol";
import type { TabInput } from "../protocol";
import type { ClaimedDevice } from "./claim-runner";
import { createDevices, type Devices, type DevicesDeps, type Workspace } from "./devices";
import type { AgentLease } from "./leases";
import type { LiveViewing } from "./live/views";
import { EMPTY_STATE, type SavedState } from "./saved-state";
import { lease, NOW } from "./testing";

/** A stand-in for warden, Orca and the plugin's storage. Orca shows one device per workspace. */
let world: {
	now: number;
	leases: AgentLease[] | "down" | "missing";
	attached: Map<string, string>;
	saved: SavedState | undefined;
	input: TabInput | undefined;
	refuse: { attach?: boolean; detach?: boolean; list?: boolean };
	/** Orca answers no attach; it finishes when the test says so. */
	slow: boolean;
	calls: string[];
	changes: number;
	/** The workspace the person is in. */
	focused: string;
	down: string[];
	/** Pids of claim processes that still run. */
	pids: number[];
	releaseFails: boolean;
	/** The live views on screen or on their way there. */
	views: LiveViewing[];
	/** The installed warden has live views. */
	streams: boolean;
	/** Whether a page is on screen to take a started device, and what happens right before it does. */
	page: { onScreen: boolean; before?: () => void | Promise<void> };
	offers: LiveOffer[];
	claims: { workspace: string; platform: string; label: string; sessionId: string | undefined; told: string[] }[];
	/** Ends the newest claim. */
	finish: (result: Result<ClaimedDevice>) => void;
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
		attach: async ({ deviceId, workspacePath }, { focus }) => {
			world.calls.push(`attach ${deviceId} ${workspacePath}${focus ? " focus" : ""}`);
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
		attachedDevices: async ({ workspacePath }) => {
			const attached = world.attached.get(workspacePath);
			return world.refuse.list ? refusal : ok(attached ? [attached] : []);
		},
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
	startable: ["ios", "android"],
	focusedWorkspace: async () => world.focused,
	viewing: () => world.views,
	hasLiveViews: async () => world.streams,
	offerLive: async (offer, claim) => {
		world.offers.push(offer);
		await world.page.before?.();
		return world.page.onScreen && claim();
	},
	running: async () => ({ down: new Set(world.down), names: new Map([["UDID-X", "Stray iPhone"]]) }),
	pidAlive: (pid) => world.pids.includes(pid),
	newLabel: () => `orca-${world.claims.length + 1}`,
	claim: async ({ workspace, platform, label }, sessionId) => {
		const { promise: result, resolve } = Promise.withResolvers<Result<ClaimedDevice>>();
		const { promise: over, resolve: leave } = Promise.withResolvers<void>();
		const told: string[] = [];
		world.claims.push({ workspace: workspace.path, platform, label, sessionId, told });
		world.finish = resolve;
		const drop = () => {
			told.push("drop");
			resolve({ success: false, error: "ended" });
			leave();
		};
		return ok({ pid: 7, result, over, keep: () => void told.push("keep"), drop });
	},
	queuePlace: async () => undefined,
	heartbeat: async (leaseId) => {
		world.calls.push(`heartbeat ${leaseId}`);
		return ok(null);
	},
	release: async (leaseId) => {
		world.calls.push(`release ${leaseId}`);
		if (world.releaseFails) return { success: false, error: "store is locked" };
		if (Array.isArray(world.leases)) world.leases = world.leases.filter((other) => other.leaseId !== leaseId);
		return ok({ notes: [] });
	},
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
		focused: "a",
		down: [],
		pids: [],
		releaseFails: false,
		views: [],
		streams: true,
		page: { onScreen: true },
		offers: [],
		claims: [],
		finish: () => {},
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
			startable: ["ios", "android"],
			starts: [],
			foreign: [],
			devices: [
				{
					leaseId: "l_1",
					name: "warden-iphone-17-1",
					platform: "ios",
					label: "checkout",
					matchedBy: "session",
					expiry: { kind: "at", at: NOW + 60_000 },
					tab: { kind: "closed" },
					startedHere: false,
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
		expect(world.calls).toEqual(["attach UDID-1 /w/a focus"]);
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
		expect(world.calls).toEqual(["attach UDID-1 /w/a focus", "detach UDID-1", "attach UDID-1 /w/b focus"]);
		await devices.check();
		expect([...world.attached]).toEqual([["/w/b", "UDID-1"]]);
		expect(await ended()).toEqual(["reassigned done"]);
	});

	test("a device the person already closed in Orca is not detached from anyone else", async () => {
		await open();
		world.attached.clear();
		world.leases = [];
		await devices.check();
		expect(world.calls).toEqual(["attach UDID-1 /w/a focus"]);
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

test("a tab check that gets no answer about input keeps the last one; Device Hub starting later is noticed", async () => {
	const input = async () => (await snapshot()).devices[0]?.tab;
	const later = async (next: TabInput | undefined) => {
		world.input = next;
		world.now += 5_000;
		await devices.check();
		return input();
	};
	await open();
	expect(await later("device-hub")).toEqual({ kind: "open", input: "device-hub" });
	expect(await later(undefined)).toEqual({ kind: "open", input: "device-hub" });
	expect(await later("ready")).toEqual({ kind: "open", input: "ready" });
	expect(await later("device-hub")).toEqual({ kind: "open", input: "device-hub" });
});

test("nothing but a click brings the tab to the front", async () => {
	await open();
	world.calls = [];
	for (let i = 0; i < 3; i++) {
		world.now += 5_000;
		await devices.check();
	}
	devices = createDevices(deps);
	await devices.check();
	expect(world.calls.filter((call) => call.startsWith("attach"))).toEqual([]);
	await open();
	expect(world.calls).toEqual(["attach UDID-1 /w/a focus"]);
});

describe("a device that is not running", () => {
	test("is not offered, nor opened: Orca would boot it", async () => {
		world.down = ["UDID-1"];
		expect((await snapshot()).devices[0]?.tab).toEqual({ kind: "down", open: false });
		expect(await open()).toMatchObject({ error: { code: "not-running" } });
		expect(world.calls).toEqual([]);
	});

	test("can still be detached when it went down in the tab", async () => {
		await open();
		world.down = ["UDID-1"];
		expect((await snapshot()).devices[0]?.tab).toEqual({ kind: "down", open: true });
		expect((await devices.close({ leaseId: "l_1", workspaceId: "a" })).success).toBe(true);
	});
});

describe("a device in the tab that this workspace does not lease", () => {
	const foreign = async () => {
		world.now += 5_000;
		return (await snapshot()).foreign;
	};

	test("is named, with the workspace that leases it", async () => {
		world.leases = [lease({ owner: { kind: "folder", cwd: "/w/b/app" } })];
		world.attached.set("/w/a", "UDID-1");
		const named = { deviceId: "UDID-1", name: "warden-iphone-17-1" };
		expect(await foreign()).toEqual([{ ...named, lease: { kind: "leased", workspace: "Bee" } }]);
		world.leases = [lease({ owner: { kind: "session", sessionId: "s2" } })];
		expect(await foreign()).toEqual([{ ...named, lease: { kind: "leased", workspace: "Bee" } }]);
		world.leases = [lease({ owner: { kind: "session", sessionId: "secret" } })];
		expect(await foreign()).toEqual([{ ...named, lease: { kind: "leased" } }]);
	});

	test("is still named once the workspace that leases it opens it too", async () => {
		world.leases = [lease({ owner: { kind: "folder", cwd: "/w/b/app" } })];
		expect(await open("l_1", "b")).toMatchObject({ success: true });
		world.attached.set("/w/a", "UDID-1");
		expect(await foreign()).toEqual([
			{ deviceId: "UDID-1", name: "warden-iphone-17-1", lease: { kind: "leased", workspace: "Bee" } },
		]);
	});

	test("without a lease nothing reserves it, and nothing touches it", async () => {
		world.leases = [];
		world.attached.set("/w/a", "UDID-X");
		expect(await foreign()).toEqual([{ deviceId: "UDID-X", name: "Stray iPhone", lease: { kind: "none" } }]);
		await devices.check();
		expect(world.calls).toEqual([]);
	});

	test("the workspace's own devices are not foreign, nor is anything when Orca does not answer", async () => {
		await open();
		expect(await foreign()).toEqual([]);
		world.attached.set("/w/a", "UDID-X");
		world.refuse.list = true;
		expect(await foreign()).toEqual([]);
	});
});

describe("starting a device", () => {
	const started = { leaseId: "l_9", deviceId: "UDID-9", name: "warden-iphone-17-9" };
	const input = { leaseId: "l_9", workspaceId: "a" };
	const start = async (workspaceId = "a") => {
		const answer = await devices.start({ workspaceId, platform: "ios" });
		await Bun.sleep(1);
		return answer;
	};
	/** warden inserts the lease first and answers once the device is up. */
	const boot = async (owner: AgentLease["owner"] = { kind: "folder", cwd: "/w/a" }) => {
		const label = world.claims.at(-1)?.label ?? "";
		if (Array.isArray(world.leases)) world.leases = [...world.leases, lease({ ...started, label, owner })];
	};
	const finish = async () => {
		world.finish(ok(started));
		await Bun.sleep(5);
	};
	beforeEach(() => {
		world.leases = [];
	});

	test("claims in the workspace's folder, for its agent when there is exactly one", async () => {
		expect(await start()).toEqual({ success: true, data: null });
		const both = sessions.b;
		try {
			sessions.b = ["s2", "s3"];
			await start("b");
			sessions.b = ["s2", "s2"];
			await devices.start({ workspaceId: "b", platform: "android" });
			await Bun.sleep(1);
			sessions.a = [];
			await devices.start({ workspaceId: "a", platform: "android" });
			await Bun.sleep(1);
		} finally {
			sessions.a = ["s1"];
			sessions.b = both ?? [];
		}
		expect(world.claims.map((claim) => [claim.workspace, claim.sessionId])).toEqual([
			["/w/a", "s1"],
			["/w/b", undefined],
			["/w/b", "s2"],
			["/w/a", undefined],
		]);
	});

	test("two clicks at once claim one device", async () => {
		await Promise.all([start(), start()]);
		expect(world.claims).toHaveLength(1);
	});

	test("is refused for a workspace that is not here", async () => {
		expect(await start("unknown")).toMatchObject({ error: { code: "unavailable" } });
		expect(world.claims).toEqual([]);
	});

	test("while it boots there is a start and no card; then it opens by itself, in front", async () => {
		await start();
		await boot();
		expect(await snapshot()).toMatchObject({
			devices: [],
			starts: [{ platform: "ios", status: { kind: "starting" } }],
		});
		await finish();
		expect(await snapshot()).toMatchObject({
			starts: [],
			devices: [{ leaseId: "l_9", startedHere: true, tab: { kind: "open" } }],
		});
		expect(world.calls).toEqual(["attach UDID-9 /w/a focus"]);
		expect(world.claims[0]?.told).toEqual(["keep"]);
		expect(world.saved).toMatchObject({ started: [{ leaseId: "l_9", workspaceId: "a" }], starting: [] });
	});

	test("in a workspace the person has left it opens without coming to the front", async () => {
		await start();
		await boot();
		world.focused = "b";
		await finish();
		expect(world.calls).toEqual(["attach UDID-9 /w/a"]);
	});

	test("it does not replace a device that was opened meanwhile, only one from before", async () => {
		world.leases = [lease()];
		await open();
		world.now += 1_000;
		await start();
		await boot();
		await finish();
		expect(await tabs()).toEqual(["l_1 closed", "l_9 open"]);

		await start();
		world.now += 1_000;
		await open();
		started.leaseId = "l_10";
		started.deviceId = "UDID-10";
		await boot();
		await finish();
		started.leaseId = "l_9";
		started.deviceId = "UDID-9";
		expect(await tabs()).toEqual(["l_1 open", "l_9 closed", "l_10 closed"]);
	});

	describe("while Device Hub holds its input", () => {
		const view = (over: Partial<LiveViewing> = {}): LiveViewing => ({
			workspaceId: "a",
			leaseId: "l_1",
			since: world.now,
			shown: true,
			...over,
		});
		const land = async () => {
			await start();
			await boot();
			await finish();
		};
		beforeEach(() => {
			world.input = "device-hub";
		});

		test("it lands in the live view, not in the tab", async () => {
			await land();
			expect(world.offers).toEqual([{ ...input, name: started.name }]);
			expect(world.calls).toEqual([]);
			expect(await tabs()).toEqual(["l_9 closed"]);
			expect(world.saved).toMatchObject({ open: [], started: [{ leaseId: "l_9" }] });
		});

		test("the tab takes it when no page is on screen, or warden has no live view", async () => {
			world.page.onScreen = false;
			await land();
			expect(world.offers).toHaveLength(1);
			expect(world.calls).toEqual(["attach UDID-9 /w/a focus"]);

			world.calls = [];
			world.offers = [];
			world.leases = [];
			world.streams = false;
			await land();
			expect(world.offers).toEqual([]);
			expect(world.calls).toEqual(["attach UDID-9 /w/a focus"]);
		});

		test("in a workspace the person has left it goes to the tab, without coming to the front", async () => {
			await start();
			await boot();
			world.focused = "b";
			await finish();
			expect(world.offers).toEqual([]);
			expect(world.calls).toEqual(["attach UDID-9 /w/a"]);
		});

		test("the person leaves while it is offered: the tab, without coming to the front", async () => {
			world.page = {
				onScreen: false,
				before: () => {
					world.focused = "b";
				},
			};
			await land();
			expect(world.calls).toEqual(["attach UDID-9 /w/a"]);
		});

		test("a device opened while it is offered stays, wherever it was opened", async () => {
			world.leases = [lease()];
			world.page.before = () => {
				world.now += 1_000;
				world.views = [view({ shown: false })];
			};
			await land();
			expect(world.offers).toHaveLength(1);
			expect(world.calls).toEqual([]);
		});

		test("one that can take input keeps the tab", async () => {
			for (const answer of ["ready", undefined] as const) {
				world.input = answer;
				world.leases = [];
				world.calls = [];
				await land();
				expect(world.offers).toEqual([]);
				expect(world.calls).toEqual(["attach UDID-9 /w/a focus"]);
			}
		});
	});

	test("it does not replace a live view opened meanwhile, also one that is closed again; only one from before", async () => {
		world.leases = [lease()];
		await start();
		world.now += 1_000;
		await devices.viewed({ leaseId: "l_1", workspaceId: "a" });
		await boot();
		await finish();
		expect(world.calls).toEqual([]);

		world.leases = [lease()];
		world.now += 1_000;
		await start();
		await boot();
		await finish();
		expect(world.calls).toEqual(["attach UDID-9 /w/a focus"]);
	});

	test("it stays listed, with its Stop, when its agent is gone", async () => {
		await start();
		await boot({ kind: "session", sessionId: "s1" });
		await finish();
		sessions.a = [];
		try {
			expect((await snapshot()).devices).toMatchObject([{ leaseId: "l_9", matchedBy: "started", startedHere: true }]);
			expect((await open("l_9")).success).toBe(true);
		} finally {
			sessions.a = ["s1"];
		}
	});

	test("a restarted worker still knows it, and may stop it", async () => {
		await start();
		await boot();
		await finish();
		await devices.letGo();
		devices = createDevices(deps);
		await devices.check();
		expect((await snapshot()).devices).toMatchObject([{ leaseId: "l_9", startedHere: true }]);
		expect(await devices.stop(input)).toEqual({ success: true, data: null });
		expect(world.leases).toEqual([]);
	});

	test("one whose lease ran out is forgotten", async () => {
		await start();
		await boot();
		await finish();
		world.leases = [];
		await devices.check();
		expect(world.saved?.started).toEqual([]);
		expect(await devices.stop(input)).toMatchObject({ error: { code: "not-started-here" } });
	});

	describe("cancelled, or cut off by a restart", () => {
		test("a worker that stops drops the claim; the next one says so and sees to what is left", async () => {
			await start();
			await boot();
			expect(world.saved?.starting).toEqual([{ label: "orca-1", platform: "ios", workspaceId: "a", pid: 7 }]);
			world.pids = [7];
			await devices.letGo();
			expect(world.claims[0]?.told).toEqual(["drop"]);

			world.saved = { ...EMPTY_STATE, starting: [{ label: "orca-1", platform: "ios", workspaceId: "a", pid: 7 }] };
			devices = createDevices(deps);
			await devices.check();
			expect(world.calls).toEqual([]);
			expect(await snapshot()).toMatchObject({ devices: [], starts: [{ status: { kind: "failed" } }] });

			world.pids = [];
			await devices.check();
			expect(world.calls).toEqual(["release l_9"]);
			expect(world.saved?.starting).toEqual([]);
			await devices.dismissStart({ workspaceId: "a", platform: "ios" });
			expect((await snapshot()).starts).toEqual([]);
		});

		test("a lease a cancelled claim failed to give back is given back", async () => {
			await start();
			await boot();
			await devices.cancelStart({ workspaceId: "a", platform: "ios" });
			await Bun.sleep(5);
			expect(world.calls).toEqual(["release l_9"]);
			expect(world.leases).toEqual([]);
			expect(await snapshot()).toMatchObject({ devices: [], starts: [] });
		});

		test("nothing else is released, whatever its label", async () => {
			world.leases = [lease({ label: "orca" }), lease({ leaseId: "l_2", deviceId: "UDID-2", label: "orca-9" })];
			await start();
			await devices.cancelStart({ workspaceId: "a", platform: "ios" });
			await Bun.sleep(5);
			expect(world.calls).toEqual([]);
		});
	});

	describe("stop", () => {
		test("detaches, then releases and shuts down", async () => {
			await start();
			await boot();
			await finish();
			world.calls = [];
			expect(await devices.stop(input)).toEqual({ success: true, data: null });
			expect(world.calls).toEqual(["detach UDID-9", "release l_9"]);
			expect(await snapshot()).toMatchObject({ devices: [], ended: [] });
			expect(world.saved).toMatchObject({ open: [], started: [] });
		});

		test("never reaches a device that was not started here, nor another workspace's", async () => {
			world.leases = [lease()];
			expect(await devices.stop({ leaseId: "l_1", workspaceId: "a" })).toMatchObject({
				error: { code: "not-started-here" },
			});
			await start();
			await boot();
			await finish();
			world.calls = [];
			expect(await devices.stop({ ...input, workspaceId: "b" })).toMatchObject({ error: { code: "not-started-here" } });
			expect(world.calls).toEqual([]);
		});

		test("looks at the lease again right before it releases", async () => {
			await start();
			await boot();
			await finish();
			const slow = createDevices({
				...deps,
				orca: {
					...deps.orca,
					detach: async (target) => {
						const done = await deps.orca.detach(target);
						world.leases = [lease({ leaseId: "l_new", deviceId: "UDID-9" })];
						return done;
					},
				},
			});
			expect(await slow.stop(input)).toMatchObject({ error: { code: "not-leased-here" } });
			expect(world.calls).not.toContain("release l_9");
			expect(world.leases).toHaveLength(1);
		});

		test("a refusal leaves it listed, with its button", async () => {
			await start();
			await boot();
			await finish();
			world.releaseFails = true;
			expect(await devices.stop(input)).toEqual({
				success: false,
				error: { code: "warden-failed", message: "store is locked" },
			});
			expect((await snapshot()).devices).toMatchObject([{ leaseId: "l_9", startedHere: true }]);
		});
	});

	describe("the lease is extended", () => {
		const beats = async (minutes: number) => {
			world.calls = [];
			for (let i = 0; i < minutes; i++) {
				world.now += 60_000;
				await devices.check();
			}
			return world.calls.filter((call) => call.startsWith("heartbeat"));
		};

		test("every few minutes while the device is open in the tab, and not after", async () => {
			await start();
			await boot();
			await finish();
			expect(await beats(11)).toEqual(["heartbeat l_9", "heartbeat l_9", "heartbeat l_9"]);
			world.attached.clear();
			world.now += 5_000;
			await devices.check();
			expect(await beats(11)).toEqual([]);
			await open("l_9");
			await devices.close(input);
			expect(await beats(11)).toEqual([]);
		});

		test("also while its live view shows, at once when that opens, and not after", async () => {
			world.input = "device-hub";
			await start();
			await boot();
			await finish();
			expect(await beats(11)).toEqual([]);
			world.views = [{ ...input, since: world.now, shown: false }];
			expect(await beats(11)).toEqual([]);
			world.views = [{ ...input, since: world.now, shown: true }];
			await devices.viewed(input);
			expect(world.calls).toEqual(["heartbeat l_9"]);
			expect(await beats(11)).toEqual(["heartbeat l_9", "heartbeat l_9"]);
			world.views = [];
			expect(await beats(11)).toEqual([]);
		});

		test("once, not twice, when the tab and a live view both show it", async () => {
			await start();
			await boot();
			await finish();
			world.views = [{ ...input, since: world.now, shown: true }];
			expect(await beats(5)).toEqual(["heartbeat l_9"]);
		});

		test("never for a device an agent claimed, nor for a started one shown as another workspace's", async () => {
			world.leases = [lease()];
			await open();
			world.views = [{ leaseId: "l_1", workspaceId: "a", since: world.now, shown: true }];
			await devices.viewed({ leaseId: "l_1", workspaceId: "a" });
			expect(await beats(11)).toEqual([]);

			world.input = "device-hub";
			await start();
			await boot();
			await finish();
			world.views = [{ leaseId: "l_9", workspaceId: "b", since: world.now, shown: true }];
			expect(await beats(11)).toEqual([]);
		});
	});
});
