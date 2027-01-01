import { describe, expect, test } from "bun:test";
import type { AdmissionView } from "@delacour/warden-core/claim";
import type { Lease, Owner, QueueEntry } from "@delacour/warden-core/types";
import {
	DEFAULT_POLICY,
	isRelayOwner,
	MEASURED_MAX_AGE_MS,
	policyAdmission,
	readMeasured,
	readPolicy,
	readStatSent,
	relayDeviceCount,
	saveMeasured,
	savePolicy,
	saveStatSent,
} from "./policy";

function memStore() {
	const meta = new Map<string, string>();
	return {
		getMeta: (k: string) => meta.get(k),
		setMeta: (k: string, v: string) => void meta.set(k, v),
		meta,
	};
}

const alice: Owner = { kind: "host", machineId: "m1", user: "alice", org: "org1" };
const aliceLaptop2: Owner = { kind: "host", machineId: "m2", user: "alice", org: "org1" };
const bob: Owner = { kind: "host", machineId: "m3", user: "bob", org: "org1" };
const sshGrant: Owner = { kind: "host", machineId: "m4", user: "carol" };
const local: Owner = { kind: "user", pid: 1, cwd: "/" };

let seq = 0;
function lease(owner: Owner, extra: Partial<Lease> = {}): Lease {
	seq += 1;
	return {
		id: `l${seq}`,
		resource: { kind: "device", platform: "ios", id: `udid-${seq}`, name: "iPhone" },
		owner,
		acquiredAt: 0,
		heartbeatAt: 1_000,
		ttlMs: 60_000,
		...extra,
	} as Lease;
}

const alive = () => true;

describe("stored policy", () => {
	test("no policy stored: the default (no extra caps)", () => {
		expect(readPolicy(memStore())).toEqual(DEFAULT_POLICY);
		expect(DEFAULT_POLICY).toEqual({ maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false });
	});

	test("stored, then replaced by a newer one", () => {
		const store = memStore();
		savePolicy(store, { t: "policy", maxDevices: 2, maxMemPct: null, maxCpuPct: null, exclusive: false });
		expect(readPolicy(store).maxDevices).toBe(2);
		savePolicy(store, { t: "policy", maxDevices: 4, maxMemPct: 80, maxCpuPct: 90, exclusive: true });
		expect(readPolicy(store)).toEqual({ maxDevices: 4, maxMemPct: 80, maxCpuPct: 90, exclusive: true });
	});

	test("a tampered stored value reads as the default, never as no-policy-at-all", () => {
		const store = memStore();
		store.setMeta("host_policy", '{"maxDevices":"lots"}');
		expect(readPolicy(store)).toEqual(DEFAULT_POLICY);
	});
});

describe("measured average", () => {
	test("fresh is read back; stale or missing is undefined", () => {
		const store = memStore();
		expect(readMeasured(store, 0)).toBeUndefined();
		saveMeasured(store, { memUsedPct: 70, cpuUsedPct: 20 }, 1_000);
		expect(readMeasured(store, 2_000)).toEqual({ memUsedPct: 70, cpuUsedPct: 20 });
		expect(readMeasured(store, 1_000 + MEASURED_MAX_AGE_MS + 1)).toBeUndefined();
	});

	test("last stat sent", () => {
		const store = memStore();
		expect(readStatSent(store)).toBeUndefined();
		saveStatSent(store, 42);
		expect(readStatSent(store)).toBe(42);
	});
});

describe("isRelayOwner", () => {
	test("only a host owner with an org (from the relay); ssh grants and local owners are not", () => {
		expect(isRelayOwner(alice)).toBe(true);
		expect(isRelayOwner(sshGrant)).toBe(false);
		expect(isRelayOwner(local)).toBe(false);
	});
});

describe("relayDeviceCount", () => {
	test("live sim/emulator leases held by relay owners only", () => {
		const leases = [
			lease(alice),
			lease(bob),
			lease(sshGrant),
			lease(local),
			lease(alice, { resource: { kind: "port", port: 8081 } } as Partial<Lease>),
			lease(bob, { heartbeatAt: -1_000_000 }),
		];
		expect(relayDeviceCount(leases, 2_000, alive)).toBe(2);
	});
});

describe("policyAdmission", () => {
	const view = (over: Partial<AdmissionView> = {}): AdmissionView => ({
		leases: [],
		queue: [],
		queueId: "q_me",
		enqueuedAt: 1_000,
		devices: 1,
		boots: 1,
		now: 2_000,
		...over,
	});
	const row = (id: string, owner: Owner, enqueuedAt: number): QueueEntry => ({
		id,
		platform: "ios",
		profile: "iphone-17",
		units: 1,
		priority: 0,
		enqueuedAt,
		heartbeatAt: 2_000,
		owner,
	});
	const base = { owner: alice, pidAlive: alive, measured: undefined };

	test("default policy lets a relay claim through", () => {
		expect(policyAdmission({ ...base, policy: DEFAULT_POLICY, view: view() })).toBeUndefined();
	});

	test("count cap: at the cap the claim is held (cpu-budget), counting the devices this claim takes", () => {
		const policy = { ...DEFAULT_POLICY, maxDevices: 2 };
		expect(policyAdmission({ ...base, policy, view: view({ leases: [lease(bob)] }) })).toBeUndefined();
		const held = policyAdmission({ ...base, policy, view: view({ leases: [lease(bob), lease(bob)] }) });
		expect(held).toMatchObject({ kind: "hold", reason: "cpu-budget" });
		expect(policyAdmission({ ...base, policy, view: view({ devices: 2, leases: [lease(bob)] }) })?.kind).toBe("hold");
	});

	test("a cap of 0 holds even with nothing leased", () => {
		const policy = { ...DEFAULT_POLICY, maxDevices: 0 };
		expect(policyAdmission({ ...base, policy, view: view() })?.kind).toBe("hold");
	});

	test("exclusive: refused while another user holds a device; the same user on another laptop is fine", () => {
		const policy = { ...DEFAULT_POLICY, exclusive: true };
		const refused = policyAdmission({ ...base, policy, view: view({ leases: [lease(bob)] }) });
		expect(refused?.kind).toBe("refuse");
		expect(refused?.message).toContain("exclusive");
		expect(refused?.message).not.toContain("bob");
		expect(policyAdmission({ ...base, policy, view: view({ leases: [lease(aliceLaptop2)] }) })).toBeUndefined();
		expect(policyAdmission({ ...base, policy, view: view({ leases: [lease(local)] }) })?.kind).toBe("refuse");
	});

	test("exclusive: a device this Mac's own gc is shutting down is nobody's; the same label on a member's lease still counts", () => {
		const policy = { ...DEFAULT_POLICY, exclusive: true };
		const ask = (held: Lease) => policyAdmission({ ...base, policy, view: view({ leases: [held] }) });
		expect(ask(lease(local, { label: "gc-shutdown" }))).toBeUndefined();
		expect(ask(lease(bob, { label: "gc-shutdown" }))?.kind).toBe("refuse");
		expect(ask(lease(local))?.kind).toBe("refuse");
	});

	test("exclusive: another user's claim queued before this one holds the host; one queued after does not", () => {
		const policy = { ...DEFAULT_POLICY, exclusive: true };
		const ahead = view({ queue: [row("q_bob", bob, 500), row("q_me", alice, 1_000)] });
		expect(policyAdmission({ ...base, policy, view: ahead })?.kind).toBe("refuse");
		const tie = view({ queue: [row("q_a", bob, 1_000)] });
		expect(policyAdmission({ ...base, policy, view: tie })?.kind).toBe("refuse");
		const behind = view({ queue: [row("q_bob", bob, 1_500), row("q_me", alice, 1_000)] });
		expect(policyAdmission({ ...base, policy, view: behind })).toBeUndefined();
		const mine = view({ queue: [row("q_other_laptop", aliceLaptop2, 500)] });
		expect(policyAdmission({ ...base, policy, view: mine })).toBeUndefined();
	});

	test("ceilings hold boots (memory-pressure / host-load); reusing a booted device goes through", () => {
		const policy = { ...DEFAULT_POLICY, maxMemPct: 80, maxCpuPct: 90 };
		const mem = { memUsedPct: 81, cpuUsedPct: 10 };
		const cpu = { memUsedPct: 10, cpuUsedPct: 91 };
		expect(policyAdmission({ ...base, policy, measured: mem, view: view() })).toMatchObject({
			kind: "hold",
			reason: "memory-pressure",
		});
		expect(policyAdmission({ ...base, policy, measured: cpu, view: view() })).toMatchObject({
			kind: "hold",
			reason: "host-load",
		});
		expect(policyAdmission({ ...base, policy, measured: cpu, view: view({ boots: 0 }) })).toBeUndefined();
		const under = { memUsedPct: 80, cpuUsedPct: 90 };
		expect(policyAdmission({ ...base, policy, measured: under, view: view() })).toBeUndefined();
		expect(policyAdmission({ ...base, policy, measured: undefined, view: view() })).toBeUndefined();
		const blank = { memUsedPct: null, cpuUsedPct: null };
		expect(policyAdmission({ ...base, policy, measured: blank, view: view() })).toBeUndefined();
	});
});
