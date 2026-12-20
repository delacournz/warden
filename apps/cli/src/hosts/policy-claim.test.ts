import { describe, expect, test } from "bun:test";
import type { CapacityDeps } from "@delacour/warden-core/claim";
import type { Lease, Owner } from "@delacour/warden-core/types";
import { ok } from "@delacour/warden-types/result";
import { relayPolicyGate } from "./policy-claim";

const alice: Owner = { kind: "host", machineId: "m1", user: "alice", org: "org1" };
const bob: Owner = { kind: "host", machineId: "m3", user: "bob", org: "org1" };

function lease(owner: Owner, id: string): Lease {
	return {
		id,
		resource: { kind: "device", platform: "ios", id, name: "iPhone" },
		owner,
		acquiredAt: 0,
		heartbeatAt: 0,
		ttlMs: 10_000_000,
	} as Lease;
}

function store(policy: object | undefined, leases: Lease[], measured?: object) {
	const meta = new Map<string, string>();
	if (policy) meta.set("host_policy", JSON.stringify(policy));
	if (measured) meta.set("host_measured", JSON.stringify(measured));
	return { getMeta: (k: string) => meta.get(k), listLeases: () => leases };
}

const policy = (p: object) => ({ maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false, ...p });

const deps: CapacityDeps = {
	budget: { memMb: 1, cpu: 1, maxUnits: 1 },
	config: {},
	hostInventory: async () => ok([]),
};

describe("relayPolicyGate", () => {
	test("no policy: passes, and the capacity reader is left as it was", async () => {
		let clock = 0;
		const gate = await relayPolicyGate({
			store: store(undefined, []),
			owner: alice,
			count: 1,
			waitMs: 0,
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
			},
		});
		expect(gate.kind).toBe("ok");
		if (gate.kind === "ok") expect(await gate.capacity(deps).pressure?.()).toEqual(ok("normal"));
	});

	test("count cap: waits, then NO_CAPACITY when --wait runs out", async () => {
		let clock = 0;
		const slept: number[] = [];
		const gate = await relayPolicyGate({
			store: store(policy({ maxDevices: 1 }), [lease(bob, "a")]),
			owner: alice,
			count: 1,
			waitMs: 5_000,
			now: () => clock,
			sleep: async (ms) => {
				slept.push(ms);
				clock += ms;
			},
		});
		expect(gate.kind).toBe("failed");
		if (gate.kind === "failed") expect(gate.error).toStartWith("NO_CAPACITY[cpu-budget]:");
		expect(slept.reduce((a, b) => a + b, 0)).toBe(5_000);
	});

	test("count cap: passes once a device frees up, and reports how long it waited", async () => {
		let clock = 0;
		const leases = [lease(bob, "a")];
		const gate = await relayPolicyGate({
			store: store(policy({ maxDevices: 1 }), leases),
			owner: alice,
			count: 1,
			waitMs: 60_000,
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
				leases.pop();
			},
		});
		expect(gate).toMatchObject({ kind: "ok", waitedMs: 2_000 });
	});

	test("exclusive: refused at once", async () => {
		const gate = await relayPolicyGate({
			store: store(policy({ exclusive: true }), [lease(bob, "a")]),
			owner: alice,
			count: 1,
			waitMs: 60_000,
			now: () => 0,
			sleep: async () => {
				throw new Error("must not wait");
			},
		});
		expect(gate.kind).toBe("refused");
	});

	test("measured ceiling: over the 3-sample average the boots are held", async () => {
		const gate = await relayPolicyGate({
			store: store(policy({ maxMemPct: 50 }), [], { memUsedPct: 70, cpuUsedPct: 10, at: 0 }),
			owner: alice,
			count: 1,
			waitMs: 0,
			now: () => 1_000,
			sleep: async () => undefined,
		});
		expect(gate.kind).toBe("ok");
		if (gate.kind === "ok") expect(await gate.capacity(deps).pressure?.()).toEqual(ok("critical"));
	});
});
