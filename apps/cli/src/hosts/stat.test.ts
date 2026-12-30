import { afterEach, describe, expect, test } from "bun:test";
import { UNLIMITED_BUDGET } from "@delacour/warden-core/capacity";
import { PRIORITY, type WaitReason } from "@delacour/warden-core/queue";
import { hostOwnerFromRelay, type Lease, type Owner, type Resource, sameOwner } from "@delacour/warden-core/types";
import { resolveOwner } from "../claim-flags";
import { capacityCommand } from "../commands/capacity";
import { queueCommand } from "../commands/queue";
import { fakeSimctl, wardenSim } from "../simctl.testing";
import { type TestContext, testContext } from "../testing";
import { decodeControl, encodeControl, type RelayStat, STAT_INTERVAL_MS, STAT_JITTER } from "./relay-protocol";
import {
	activeOwners,
	buildStat,
	type MeasuredUsage,
	nextStatDelayMs,
	ownerIdentity,
	readStat,
	readStatInput,
	STAT_READ_WAIT_MS,
	STAT_REPEAT_MAX_AGE_MS,
	steadyStat,
} from "./stat";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

const NOW = 10 * 60_000;
const agent: Owner = {
	kind: "agent",
	sessionId: "sess-secret",
	cwd: "/Users/someone/secret-repo",
	repo: "secret-repo",
};
const NO_READING: MeasuredUsage = { memUsedPct: null, cpuUsedPct: null };

function enqueue(c: TestContext, id: string, enqueuedAt: number, reason?: WaitReason) {
	c.db.enqueue({
		id,
		platform: "ios",
		profile: "iphone-17",
		units: 1,
		priority: PRIORITY.normal,
		enqueuedAt,
		heartbeatAt: enqueuedAt,
		owner: agent,
		pid: 424242,
		label: "label-secret",
		...(reason !== undefined ? { reason } : {}),
	});
}

/** One fake host: three booted sims (one foreign, one slimmed), a stopped one, three waiting claims. */
function fakeHost(argv: string[]): TestContext {
	const c = testContext(argv, {
		now: () => NOW,
		exec: fakeSimctl([
			wardenSim(1, "Booted"),
			wardenSim(2, "Booted"),
			wardenSim(3),
			{ udid: "UDID-SECRET", name: "Mine", state: "Booted" },
		]),
	});
	c.env = { ...c.env, WARDEN_CAPACITY: "on", WARDEN_CAPACITY_HEADROOM_GB: "8", WARDEN_CAPACITY_MAX: "3" };
	c.db.recordDevice({ platform: "ios", id: "U1", name: "warden-iphone-17-1" }, 1);
	c.db.recordDevice({ platform: "ios", id: "U2", name: "warden-iphone-17-2" }, 1);
	c.db.setSlimmed("ios", "U2", 2);
	enqueue(c, "q_a", 0, "ram-budget");
	enqueue(c, "q_b", 60_000, "ram-budget");
	enqueue(c, "q_c", 120_000, "device-limit");
	enqueue(c, "q_legacy", 180_000);
	return c;
}

async function statOf(c: TestContext, measured = NO_READING) {
	return buildStat(await readStatInput(c, resolveOwner(c), measured, () => true));
}

describe("buildStat", () => {
	test("equals the `capacity --json` and `queue --json` figures for the same host", async () => {
		ctx = fakeHost(["--json"]);
		expect(await capacityCommand.run(ctx)).toBe(0);
		const cap = JSON.parse(ctx.stdout.join("\n"));
		ctx.stdout.length = 0;
		expect(await queueCommand.run(ctx)).toBe(0);
		const q = JSON.parse(ctx.stdout.join("\n"));
		const stat = await statOf(ctx);

		expect(stat.enforced).toBe(cap.enforced);
		expect(stat.host).toEqual({
			totalMemGb: cap.host.totalMemGb,
			perfCores: cap.host.perfCores,
			effCores: cap.host.effCores,
		});
		expect(stat.budget).toEqual(cap.budget);
		expect(stat.usage).toEqual({
			memMb: cap.usage.total.memMb,
			units: cap.usage.total.units,
			ios: { booted: cap.usage.ios.booted },
			android: { booted: cap.usage.android.booted },
		});
		expect(stat.pressure).toBe(cap.pressure);
		expect(stat.blocked).toEqual(cap.blocked);
		expect(stat.queue.depth).toBe(q.queue.length);
		const counted: Record<string, number> = {};
		for (const r of q.queue as { reason?: string }[]) if (r.reason) counted[r.reason] = (counted[r.reason] ?? 0) + 1;
		expect(stat.queue.byReason).toEqual(counted);
	});

	test("a readable non-normal pressure holds the next boot, in `capacity --json` and in the stat alike", async () => {
		const pressured = () =>
			testContext(["--json"], {
				now: () => NOW,
				exec: fakeSimctl(
					[wardenSim(1, "Booted")],
					[],
					[
						["sysctl -n kern.memorystatus_vm_pressure_level", { stdout: "4\n" }],
						["cat /proc/meminfo", { stdout: "MemTotal: 1000000 kB\nMemAvailable: 10000 kB\n" }],
					]
				),
			});
		ctx = pressured();
		ctx.env = { ...ctx.env, WARDEN_CAPACITY: "on", WARDEN_CAPACITY_HEADROOM_GB: "8" };
		expect(await capacityCommand.run(ctx)).toBe(0);
		const cap = JSON.parse(ctx.stdout.join("\n"));
		expect(cap.pressure).toBe("critical");
		expect(cap.blocked).toEqual({ ios: "memory-pressure", android: "memory-pressure" });
		const stat = await statOf(ctx);
		expect(stat.pressure).toBe("critical");
		expect(stat.blocked).toEqual(cap.blocked);
	});

	test("queue: depth counts every claim (reason-less too), byReason leaves zero reasons out", async () => {
		ctx = fakeHost(["--json"]);
		const stat = await statOf(ctx);
		expect(stat.queue).toEqual({ depth: 4, byReason: { "ram-budget": 2, "device-limit": 1 } });
	});

	test("survives the frame codec unchanged", async () => {
		ctx = fakeHost(["--json"]);
		const stat = await statOf(ctx, { memUsedPct: 61.5, cpuUsedPct: 12.25 });
		expect(decodeControl(encodeControl(stat))).toStrictEqual(stat);
		const cold = await statOf(ctx);
		expect(decodeControl(encodeControl(cold))).toStrictEqual(cold);
	});

	test("an unlimited budget still yields the finite host figures (never Infinity, which JSON turns into null)", async () => {
		ctx = fakeHost(["--json"]);
		const input = await readStatInput(ctx, resolveOwner(ctx), NO_READING, () => true);
		const stat = buildStat({
			...input,
			capacity: { ...input.capacity, basis: { ...input.capacity.basis, budget: UNLIMITED_BUDGET } },
		});
		expect(Number.isFinite(stat.budget.memMb)).toBe(true);
		expect(Number.isFinite(stat.budget.cpu)).toBe(true);
		expect(stat.budget).toEqual({ memMb: 57344, cpu: 12, maxUnits: 3 });
		expect(stat.blocked).toEqual((await statOf(ctx)).blocked);
		expect(stat.blocked).toEqual({ ios: "cpu-budget", android: "cpu-budget" });
		expect(decodeControl(encodeControl(stat))).toStrictEqual(stat);
	});

	test("capacity not enforced: still the finite host budget", async () => {
		ctx = fakeHost(["--json"]);
		for (const value of ["off", "on"]) {
			ctx.env = { ...ctx.env, WARDEN_CAPACITY: value };
			const stat = await statOf(ctx);
			expect(stat.enforced).toBe(false);
			expect(stat.budget).toEqual({ memMb: 57344, cpu: 12, maxUnits: 3 });
		}
	});

	test("a bad measured value goes out as null, an out-of-range one is clamped", async () => {
		ctx = fakeHost(["--json"]);
		const input = await readStatInput(ctx, resolveOwner(ctx), NO_READING, () => true);
		expect(buildStat({ ...input, measured: { memUsedPct: Number.NaN, cpuUsedPct: 140 } }).measured).toEqual({
			memUsedPct: null,
			cpuUsedPct: 100,
		});
	});

	test("carries no name, label, path, pid, udid or lease id", async () => {
		ctx = fakeHost(["--json"]);
		const lease = ctx.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "U1", name: "warden-iphone-17-1" },
				owner: agent,
				ttlMs: 60_000,
				label: "label-secret",
				pid: 424242,
			},
			NOW
		);
		const text = encodeControl(await statOf(ctx));
		for (const secret of [
			"label-secret",
			"424242",
			"sess-secret",
			"secret-repo",
			"UDID-SECRET",
			"U1",
			"warden-iphone",
			lease.id,
			"q_a",
			"/Users",
		]) {
			expect(text).not.toContain(secret);
		}
	});
});

describe("memberDevices", () => {
	test("the devices members hold, as the device cap counts them: not this Mac's own, an ssh laptop's or an ended lease", async () => {
		ctx = fakeHost(["--json"]);
		const input = await readStatInput(ctx, resolveOwner(ctx), NO_READING, () => true);
		const held = (id: string, owner: Owner, heartbeatAt = NOW): Lease => ({
			id,
			resource: { kind: "device", platform: "ios", id, name: id },
			owner,
			acquiredAt: heartbeatAt,
			heartbeatAt,
			ttlMs: 60_000,
		});
		const member = hostOwnerFromRelay({ machineId: "m1", user: "user-a", org: "org-1" });
		const leases = [
			held("a", member),
			held("b", agent),
			held("c", { kind: "host", machineId: "m2", user: "user-b" }),
			held("d", member, NOW - 10 * 60_000),
		];
		const stat = buildStat({ ...input, leases, pidAlive: () => false });
		expect(stat.memberDevices).toBe(1);
		expect(buildStat({ ...input, leases: [] }).memberDevices).toBe(0);
	});
});

describe("devices", () => {
	test("one row per booted device, and the frame decodes to itself", async () => {
		ctx = fakeHost(["--json"]);
		const stat = await statOf(ctx);
		expect(stat.devices).toHaveLength(stat.usage.ios.booted + stat.usage.android.booted);
		expect(decodeControl(encodeControl(stat))).toEqual(stat);
	});
});

describe("activeOwners", () => {
	const device = (id: string): Resource => ({ kind: "device", platform: "ios", id, name: id });
	const lease = (owner: Owner, resource: Resource, heartbeatAt = NOW): Lease => ({
		id: `l-${resource.kind}-${heartbeatAt}`,
		resource,
		owner,
		acquiredAt: heartbeatAt,
		heartbeatAt,
		ttlMs: 60_000,
	});
	const laptopA1: Owner = { kind: "host", machineId: "m1", user: "user-a" };
	const laptopA2: Owner = { kind: "host", machineId: "m2", user: "user-a" };
	const laptopB: Owner = { kind: "host", machineId: "m3", user: "user-b" };
	const localAgent: Owner = { kind: "agent", sessionId: "s1", cwd: "/w" };
	const localShell: Owner = { kind: "user", pid: 1, cwd: "/w" };

	test("distinct users: one relay user on two laptops is one, every local session is the Mac's one user", () => {
		const leases = [
			lease(laptopA1, device("a")),
			lease(laptopA2, device("b")),
			lease(laptopB, device("d")),
			lease(localAgent, device("c")),
			lease(localShell, device("e")),
		];
		expect(activeOwners(leases, NOW, () => false)).toBe(3);
	});

	test("owner is machine id + user + org: one user is one owner across laptops and orgs, two users in one org are two", () => {
		const relayA: Owner = hostOwnerFromRelay({ machineId: "m4", user: "user-a", org: "org-1" });
		const relayAOtherOrg: Owner = hostOwnerFromRelay({ machineId: "m5", user: "user-a", org: "org-2" });
		const relayC: Owner = hostOwnerFromRelay({ machineId: "m4", user: "user-c", org: "org-1" });
		const leases = [
			lease(laptopA1, device("a")),
			lease(relayA, device("b")),
			lease(relayAOtherOrg, device("c")),
			lease(relayC, device("d")),
		];
		expect(sameOwner(relayA, relayC)).toBe(false);
		expect(activeOwners(leases, NOW, () => false)).toBe(2);
	});

	test("only device leases count: an owner holding just a port or a build lease is not active", () => {
		const leases = [
			lease(laptopA1, device("a")),
			lease(laptopB, { kind: "port", port: 8081 }),
			lease(localShell, { kind: "build", key: "k" }),
		];
		expect(activeOwners(leases, NOW, () => false)).toBe(1);
	});

	test("a real phone attached to this Mac is not a simulator or emulator lease", () => {
		const phone: Resource = { kind: "device", platform: "ios", id: "p", name: "p", physical: { transport: "usb" } };
		expect(activeOwners([lease(laptopB, phone)], NOW, () => false)).toBe(0);
	});

	test("expired leases and leases of devices on other machines are not counted", () => {
		const leases = [
			lease(laptopA1, device("a"), NOW - 10 * 60_000),
			lease(localAgent, { kind: "remote-device", platform: "ios", id: "r", name: "r" }),
			lease(localAgent, { kind: "host-device", host: "h", remoteLeaseId: "x", platform: "ios", id: "d", name: "d" }),
		];
		expect(activeOwners(leases, NOW, () => false)).toBe(0);
		expect(activeOwners([], NOW, () => false)).toBe(0);
	});

	test("ownerIdentity: a relay user by its user id, a local owner as the Mac's user", () => {
		expect(ownerIdentity(laptopA1)).toBe(ownerIdentity(laptopA2));
		expect(ownerIdentity(laptopA1)).not.toBe(ownerIdentity(laptopB));
		expect(ownerIdentity(localAgent)).toBe(ownerIdentity(localShell));
		expect(ownerIdentity({ kind: "ci", runId: "r" })).toBe(ownerIdentity(localAgent));
	});
});

describe("nextStatDelayMs", () => {
	test(`${STAT_INTERVAL_MS} ms ± ${STAT_JITTER * 100}%`, () => {
		expect(nextStatDelayMs(() => 0)).toBe(12_000);
		expect(nextStatDelayMs(() => 0.5)).toBe(15_000);
		expect(nextStatDelayMs(() => 0.999_999)).toBeLessThanOrEqual(18_000);
		expect(nextStatDelayMs(() => 0.999_999)).toBeGreaterThan(17_999);
	});

	test("a random source out of [0, 1) stays inside the bounds", () => {
		for (const r of [-1, 2, Number.NaN]) {
			const ms = nextStatDelayMs(() => r);
			expect(ms).toBeGreaterThanOrEqual(12_000);
			expect(ms).toBeLessThanOrEqual(18_000);
		}
		for (let i = 0; i < 1000; i++) {
			const ms = nextStatDelayMs(Math.random);
			expect(ms).toBeGreaterThanOrEqual(12_000);
			expect(ms).toBeLessThanOrEqual(18_000);
		}
	});
});

describe("readStat", () => {
	/** the listing was killed at its time limit: the same "no answer" as the timer firing first */
	const NO_ANSWER: [string, { exitCode: number }] = ["xcrun simctl list devices available -j", { exitCode: 143 }];
	const booted = [wardenSim(1, "Booted"), wardenSim(2, "Booted")];
	const read = (c: TestContext) => readStat(c, resolveOwner(c), NO_READING, () => true);

	test("the figures of a host whose listings answer", async () => {
		ctx = testContext([], { now: () => NOW, exec: fakeSimctl(booted) });
		const stat = await read(ctx);
		expect(stat.success && stat.data.usage.ios.booted).toBe(2);
	});

	test("a device listing that got no answer is an error, not a host with nothing booted", async () => {
		ctx = testContext([], { now: () => NOW, exec: fakeSimctl(booted, [], [NO_ANSWER]) });
		const stat = await read(ctx);
		expect(stat.success).toBe(false);
		expect(!stat.success && stat.error).toContain("ios device listing got no answer");
	});

	test("a platform with no toolchain is still a platform with no devices", async () => {
		const noXcode: [string, { exitCode: number; stderr: string }] = [
			"xcrun simctl list devices available -j",
			{ exitCode: 72, stderr: 'xcrun: error: unable to find utility "simctl"' },
		];
		ctx = testContext([], { now: () => NOW, exec: fakeSimctl(booted, [], [noXcode]) });
		const stat = await read(ctx);
		expect(stat.success && stat.data.usage.ios.booted).toBe(0);
	});

	test("behind steadyStat, the last figures are sent again while the listing gets no answer", async () => {
		let answers = true;
		const good = fakeSimctl(booted);
		const silent = fakeSimctl(booted, [], [NO_ANSWER]);
		const c = testContext([], { now: () => NOW, exec: (cmd, opts) => (answers ? good : silent)(cmd, opts) });
		ctx = c;
		const lines: string[] = [];
		const stat = steadyStat(
			async () => {
				const r = await read(c);
				if (!r.success) throw new Error(r.error);
				return r.data;
			},
			{ now: () => NOW, log: (line) => lines.push(line) }
		);
		expect((await stat()).stat.usage.ios.booted).toBe(2);
		answers = false;
		expect((await stat()).stat.usage.ios.booted).toBe(2);
		expect(lines.join("\n")).toContain("ios device listing got no answer");
		answers = true;
		expect((await stat()).stat.usage.ios.booted).toBe(2);
		expect(lines).toHaveLength(1);
	});
});

describe("steadyStat", () => {
	/** a stat told apart by one count */
	const figures = (n: number): RelayStat => ({
		t: "stat",
		enforced: true,
		host: { totalMemGb: 64, perfCores: 8, effCores: 4 },
		budget: { memMb: 40_000, cpu: 4.8, maxUnits: null },
		usage: { memMb: 0, units: 0, ios: { booted: 0 }, android: { booted: 0 } },
		pressure: "normal",
		blocked: { ios: null, android: null },
		queue: { depth: 0, byReason: {} },
		measured: { memUsedPct: null, cpuUsedPct: null },
		activeOwners: n,
	});

	/** reads the test settles by hand, a clock it moves, and timers it fires */
	function rig(over: { maxAgeMs?: number } = {}) {
		const reads: { resolve: (s: RelayStat) => void; reject: (e: Error) => void }[] = [];
		const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
		const lines: string[] = [];
		let now = 1_000_000;
		const stat = steadyStat(
			() =>
				new Promise<RelayStat>((resolve, reject) => {
					reads.push({ resolve, reject });
				}),
			{
				now: () => now,
				schedule: (fn, ms) => {
					const t = { ms, fn, cancelled: false };
					timers.push(t);
					return () => {
						t.cancelled = true;
					};
				},
				log: (line) => lines.push(line),
				...over,
			}
		);
		return {
			stat,
			reads,
			lines,
			pending: () => timers.filter((t) => !t.cancelled),
			fire: () => {
				const t = timers.find((x) => !x.cancelled);
				if (t === undefined) throw new Error("no timer");
				t.cancelled = true;
				t.fn();
			},
			advance: (ms: number) => {
				now += ms;
			},
		};
	}
	const settled = async <T>(p: Promise<T>): Promise<T | "pending"> => {
		const pending = Symbol("pending");
		const first = await Promise.race([p, Bun.sleep(5).then(() => pending)]);
		return first === pending ? "pending" : (first as T);
	};

	test("the first figures are waited for, however long: there are none to repeat", async () => {
		const r = rig();
		const first = r.stat();
		expect(r.pending()).toHaveLength(0);
		expect(await settled(first)).toBe("pending");
		r.reads[0]?.resolve(figures(1));
		expect(await first).toEqual({ stat: figures(1), fresh: true });
	});

	test("a first read that fails rejects, so that beat is skipped", async () => {
		const r = rig();
		const first = r.stat();
		r.reads[0]?.reject(new Error("no store"));
		await expect(first).rejects.toThrow("no store");
	});

	test("figures read within the wait are the ones sent, and the wait is cancelled", async () => {
		const r = rig();
		const first = r.stat();
		r.reads[0]?.resolve(figures(1));
		await first;
		const second = r.stat();
		expect(r.pending().map((t) => t.ms)).toEqual([STAT_READ_WAIT_MS]);
		r.reads[1]?.resolve(figures(2));
		expect(await second).toEqual({ stat: figures(2), fresh: true });
		expect(r.pending()).toHaveLength(0);
		expect(r.lines).toEqual([]);
	});

	test("a read slower than the wait repeats the last figures, and only one read runs at a time", async () => {
		const r = rig();
		const first = r.stat();
		r.reads[0]?.resolve(figures(1));
		await first;

		const second = r.stat();
		expect(await settled(second)).toBe("pending");
		r.fire();
		expect(await second).toEqual({ stat: figures(1), fresh: false });
		expect(r.lines).toHaveLength(1);

		// the slow read is still running: the next beat waits on it, it does not start another
		const third = r.stat();
		expect(r.reads).toHaveLength(2);
		r.fire();
		expect((await third).stat.activeOwners).toBe(1);

		// it lands between beats: its figures are the ones repeated from then on
		r.reads[1]?.resolve(figures(2));
		await Bun.sleep(0);
		const fourth = r.stat();
		expect(r.reads).toHaveLength(3);
		r.fire();
		expect((await fourth).stat.activeOwners).toBe(2);
	});

	test("a read that fails repeats the last figures", async () => {
		const r = rig();
		const first = r.stat();
		r.reads[0]?.resolve(figures(1));
		await first;
		const second = r.stat();
		r.reads[1]?.reject(new Error("simctl did not finish"));
		expect(await second).toEqual({ stat: figures(1), fresh: false });
		expect(r.pending()).toHaveLength(0);
		expect(r.lines.join("\n")).toContain("simctl did not finish");
	});

	test("figures past the age limit are not repeated: the beat waits for the read", async () => {
		const r = rig();
		const first = r.stat();
		r.reads[0]?.resolve(figures(1));
		await first;
		r.advance(STAT_REPEAT_MAX_AGE_MS + 1);
		const second = r.stat();
		expect(r.pending()).toHaveLength(0);
		expect(await settled(second)).toBe("pending");
		r.reads[1]?.resolve(figures(2));
		expect((await second).stat.activeOwners).toBe(2);
	});

	test("a slow read that fails after its beat was answered is not reported twice", async () => {
		const r = rig();
		const first = r.stat();
		r.reads[0]?.resolve(figures(1));
		await first;
		const second = r.stat();
		r.fire();
		await second;
		r.reads[1]?.reject(new Error("late"));
		await Bun.sleep(0);
		expect(r.lines).toHaveLength(1);
	});
});
