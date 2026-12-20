import { describe, expect, test } from "bun:test";
import type { CapacityDeps } from "@delacour/warden-core/claim";
import type { Lease, Owner } from "@delacour/warden-core/types";
import { ok } from "@delacour/warden-types/result";
import {
	DEFAULT_POLICY,
	isRelayOwner,
	MEASURED_MAX_AGE_MS,
	overCeiling,
	policyGate,
	readMeasured,
	readPolicy,
	readStatSent,
	relayDeviceCount,
	saveMeasured,
	savePolicy,
	saveStatSent,
	withPolicyPressure,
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

describe("overCeiling", () => {
	const policy = { ...DEFAULT_POLICY, maxMemPct: 80, maxCpuPct: 90 };
	test("over either ceiling, by the average", () => {
		expect(overCeiling(policy, { memUsedPct: 81, cpuUsedPct: 10 })).toBe(true);
		expect(overCeiling(policy, { memUsedPct: 10, cpuUsedPct: 91 })).toBe(true);
		expect(overCeiling(policy, { memUsedPct: 80, cpuUsedPct: 90 })).toBe(false);
	});
	test("no reading, or no ceiling: not over", () => {
		expect(overCeiling(policy, undefined)).toBe(false);
		expect(overCeiling(policy, { memUsedPct: null, cpuUsedPct: null })).toBe(false);
		expect(overCeiling(DEFAULT_POLICY, { memUsedPct: 100, cpuUsedPct: 100 })).toBe(false);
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

describe("policyGate", () => {
	const base = { now: 2_000, pidAlive: alive, count: 1 };
	test("default policy lets a relay claim through", () => {
		expect(policyGate({ ...base, policy: DEFAULT_POLICY, owner: alice, leases: [] })).toEqual({ kind: "ok" });
	});

	test("count cap: at the cap the claim waits", () => {
		const policy = { ...DEFAULT_POLICY, maxDevices: 2 };
		expect(policyGate({ ...base, policy, owner: alice, leases: [lease(bob)] }).kind).toBe("ok");
		expect(policyGate({ ...base, policy, owner: alice, leases: [lease(bob), lease(bob)] }).kind).toBe("wait");
		expect(policyGate({ ...base, count: 2, policy, owner: alice, leases: [lease(bob)] }).kind).toBe("wait");
	});

	test("a cap of 0 holds even with nothing leased (the lone-device rule does not apply)", () => {
		const policy = { ...DEFAULT_POLICY, maxDevices: 0 };
		expect(policyGate({ ...base, policy, owner: alice, leases: [] }).kind).toBe("wait");
	});

	test("exclusive: refused while another user holds a device; the same user on another laptop is fine", () => {
		const policy = { ...DEFAULT_POLICY, exclusive: true };
		const refused = policyGate({ ...base, policy, owner: alice, leases: [lease(bob)] });
		expect(refused.kind).toBe("refused");
		if (refused.kind === "refused") {
			expect(refused.message).toContain("exclusive");
			expect(refused.message).not.toContain("bob");
		}
		expect(policyGate({ ...base, policy, owner: alice, leases: [lease(aliceLaptop2)] }).kind).toBe("ok");
		expect(policyGate({ ...base, policy, owner: alice, leases: [lease(local)] }).kind).toBe("refused");
	});
});

describe("withPolicyPressure", () => {
	const deps: CapacityDeps = {
		budget: { memMb: 1, cpu: 1, maxUnits: 1 },
		config: {},
		hostInventory: async () => ok([]),
		pressure: async () => ok("normal"),
	};
	test("over the ceiling the pressure reads critical, so boots are held (reuse is not)", async () => {
		const held = withPolicyPressure(deps, () => true);
		expect(await held.pressure?.()).toEqual(ok("critical"));
		const free = withPolicyPressure(deps, () => false);
		expect(await free.pressure?.()).toEqual(ok("normal"));
	});
	test("with no pressure reader the ceiling still applies", async () => {
		const { pressure: _, ...bare } = deps;
		expect(await withPolicyPressure(bare, () => false).pressure?.()).toEqual(ok("normal"));
		expect(await withPolicyPressure(bare, () => true).pressure?.()).toEqual(ok("critical"));
	});
});
