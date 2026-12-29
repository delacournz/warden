import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdmissionView } from "@delacour/warden-core/claim";
import { openStore } from "@delacour/warden-core/store";
import type { Lease, Owner } from "@delacour/warden-core/types";
import { POLICY_META } from "./policy";
import { relayAdmission } from "./policy-claim";
import { UPDATE_HOLD_META } from "./update-record";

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

const policy = (p: object) => ({ maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false, ...p });

function meta(entries: Record<string, object>) {
	const map = new Map(Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)]));
	return { getMeta: (k: string) => map.get(k), map };
}

const view = (leases: Lease[]): AdmissionView => ({
	leases,
	queue: [],
	enqueuedAt: 0,
	devices: 1,
	boots: 1,
	now: 1_000,
});

describe("relayAdmission", () => {
	test("no policy stored: nothing is held or refused", () => {
		const relay = relayAdmission({ store: meta({}), owner: alice, pidAlive: () => true });
		expect(relay.admission(view([lease(bob, "U1")]))).toBeUndefined();
		expect(relay.refused()).toBeUndefined();
	});

	test("reads the policy on every ask, so one stored mid-wait applies at the next round", () => {
		const store = meta({});
		const relay = relayAdmission({ store, owner: alice, pidAlive: () => true });
		expect(relay.admission(view([lease(bob, "U1")]))).toBeUndefined();
		store.map.set(POLICY_META, JSON.stringify(policy({ maxDevices: 1 })));
		expect(relay.admission(view([lease(bob, "U1")]))?.kind).toBe("hold");
	});

	test("a runner emptying to update holds every member claim, until the hold runs out", () => {
		const store = meta({});
		store.map.set(UPDATE_HOLD_META, "5000");
		const relay = relayAdmission({ store, owner: alice, pidAlive: () => true });
		const reuse = { ...view([]), boots: 0 };
		expect(relay.admission(reuse)).toMatchObject({ kind: "hold", message: "this runner is about to update warden" });
		expect(relay.refused()).toBeUndefined();
		expect(relay.admission({ ...reuse, now: 5_000 })).toBeUndefined();
	});

	test("an exclusive refusal is remembered for the command's exit code", () => {
		const relay = relayAdmission({
			store: meta({ [POLICY_META]: policy({ exclusive: true }) }),
			owner: alice,
			pidAlive: () => true,
		});
		expect(relay.admission(view([lease(bob, "U1")]))?.kind).toBe("refuse");
		expect(relay.refused()).toContain("exclusive");
	});
});

describe("relayAdmission.limited", () => {
	test("true while the stored policy sets any limit (read now, not at creation)", () => {
		const store = meta({});
		const relay = relayAdmission({ store, owner: alice, pidAlive: () => true });
		expect(relay.limited()).toBe(false);
		store.map.set(POLICY_META, JSON.stringify(policy({ maxCpuPct: 90 })));
		expect(relay.limited()).toBe(true);
		store.map.set(POLICY_META, JSON.stringify(policy({ exclusive: true })));
		expect(relay.limited()).toBe(true);
	});
});

describe("device cap under racing claims", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "warden-policy-race-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("two relay claims racing for the last slot: exactly one is granted, every time", async () => {
		const script = join(import.meta.dir, "policy-claim.race-fixture.ts");
		const ROUNDS = 12;
		for (let round = 0; round < ROUNDS; round++) {
			const dbPath = join(dir, `race-${round}.db`);
			const setup = openStore(dbPath);
			setup.setMeta(POLICY_META, JSON.stringify(policy({ maxDevices: 1 })));
			setup.close();
			const startAt = String(Date.now() + 400);
			const procs = ["alice", "bob"].map((user) =>
				Bun.spawn(["bun", script, dbPath, user, startAt], { stdout: "pipe", stderr: "inherit" })
			);
			const outputs = await Promise.all(procs.map(async (p) => (await new Response(p.stdout).text()).trim()));
			expect(await Promise.all(procs.map((p) => p.exited))).toEqual([0, 0]);
			expect(outputs.filter((o) => o === "granted")).toHaveLength(1);
			expect(outputs.find((o) => o !== "granted")).toStartWith("NO_CAPACITY[cpu-budget]");
			const check = openStore(dbPath);
			expect(check.listLeases().filter((l) => l.resource.kind === "device")).toHaveLength(1);
			check.close();
		}
	}, 60_000);
});
