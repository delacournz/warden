import { afterEach, describe, expect, test } from "bun:test";
import { HOST_OWNER_ENV, hostOwnerEnv } from "@delacour/warden-core/hosts/registry";
import type { HostOwner } from "@delacour/warden-core/types";
import { AUTO_GC_META_KEY, AUTO_GC_NO_BOOT_META_KEY } from "../autogc";
import { allowAutoGc } from "../autogc.testing";
import { GOLDEN_PRUNED_META_KEY } from "../golden-prune";
import { MEASURED_META, POLICY_META } from "../hosts/policy";
import { fakeSimctl, wardenSim } from "../simctl.testing";
import { type TestContext, testContext } from "../testing";
import { claimCommand } from "./claim";

/** The runner policy (stored by the uplink) gates relay callers' claims only. */

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

const alice: HostOwner = { kind: "host", machineId: "mach-a", user: "user-a", org: "org-1" };
const bob: HostOwner = { kind: "host", machineId: "mach-b", user: "user-b", org: "org-1" };
const sshCarol: HostOwner = { kind: "host", machineId: "mach-c", user: "user-c" };

function ctx(caller: HostOwner | undefined, policy: object, bobHolds = true): TestContext {
	const c = testContext(["ios", "--json", "--no-wait"], {
		os: "darwin",
		exec: fakeSimctl([wardenSim(1, "Booted"), wardenSim(2, "Booted")]),
	});
	ctxs.push(c);
	if (caller !== undefined) c.env[HOST_OWNER_ENV] = hostOwnerEnv(caller);
	c.db.setMeta(
		POLICY_META,
		JSON.stringify({ maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false, ...policy })
	);
	if (bobHolds)
		c.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "U1", name: "warden-iphone-17-1" },
				owner: bob,
				ttlMs: 600_000,
			},
			c.now()
		);
	return c;
}

describe("claim under the runner policy", () => {
	test("exclusive: a relay caller is refused (exit 2) while another user holds a device", async () => {
		const c = ctx(alice, { exclusive: true });
		expect(await claimCommand.run(c)).toBe(2);
		const all = [...c.stdout, ...c.stderr].join("\n");
		expect(all).toContain("exclusive");
		expect(all).not.toContain("user-b");
	});

	test("exclusive: another user's queued claim holds the runner too (exit 2)", async () => {
		const c = ctx(alice, { exclusive: true }, false);
		const at = c.now() - 1_000;
		c.db.enqueue({
			id: "q_bob",
			platform: "ios",
			profile: "iphone-17",
			units: 1,
			priority: 0,
			enqueuedAt: at,
			heartbeatAt: c.now(),
			owner: bob,
			pid: process.pid,
		});
		expect(await claimCommand.run(c)).toBe(2);
		expect(c.db.listLeases()).toEqual([]);
	});

	test("CPU ceiling: a relay caller's boot ends NO_CAPACITY[host-load]", async () => {
		const c = testContext(["ios", "--json", "--no-wait"], {
			os: "darwin",
			exec: fakeSimctl([wardenSim(1, "Shutdown")]),
		});
		ctxs.push(c);
		c.env[HOST_OWNER_ENV] = hostOwnerEnv(alice);
		c.db.setMeta(POLICY_META, JSON.stringify({ maxDevices: null, maxMemPct: null, maxCpuPct: 50, exclusive: false }));
		c.db.setMeta(MEASURED_META, JSON.stringify({ memUsedPct: 10, cpuUsedPct: 95, at: c.now() }));
		expect(await claimCommand.run(c)).toBe(7);
		const doc = JSON.parse(c.stdout.join("\n"));
		expect(doc.error.code).toBe("NO_CAPACITY");
		expect(JSON.stringify(doc)).toContain("host-load");
	});

	test("device cap: a relay caller at the cap ends NO_CAPACITY (exit 7) once --wait is spent", async () => {
		const c = ctx(alice, { maxDevices: 1 });
		expect(await claimCommand.run(c)).toBe(7);
		expect(JSON.parse(c.stdout.join("\n")).error.code).toBe("NO_CAPACITY");
	});

	test("device cap: a waiting claim shows in the queue and gets the device once the cap frees", async () => {
		const c = ctx(alice, { maxDevices: 1 });
		c.argv.splice(c.argv.indexOf("--no-wait"), 1, "--wait", "20s");
		const running = claimCommand.run(c);
		for (let i = 0; i < 1_200 && c.db.listQueue().length === 0; i++) await Bun.sleep(5);
		expect(c.db.listQueue().map((q) => q.reason)).toEqual(["device-limit"]);
		c.db.deleteLeases(c.db.listLeases().map((l) => l.id));
		expect(await running).toBe(0);
		expect(c.db.listQueue()).toEqual([]);
	}, 30_000);

	test("a repeat of an earlier claim (same --idempotency-key) at the cap returns its leases, not NO_CAPACITY", async () => {
		const first = ctx(alice, { maxDevices: 2 });
		first.argv.push("--idempotency-key", "k1");
		expect(await claimCommand.run(first)).toBe(0);
		const again = testContext(["ios", "--json", "--no-wait", "--idempotency-key", "k1"], {
			os: "darwin",
			exec: fakeSimctl([wardenSim(1, "Booted"), wardenSim(2, "Booted")]),
			store: first.store,
			now: first.now,
		});
		ctxs.push(again);
		again.env[HOST_OWNER_ENV] = hostOwnerEnv(alice);
		expect(await claimCommand.run(again)).toBe(0);
		expect(JSON.parse(again.stdout.join("\n")).leases[0].action).toBe("reuse");
	});

	test("background gc: a relay caller on a runner with limits gets the pass that boots nothing; without limits, the full one", async () => {
		const considered = async (policy: object) => {
			const c = ctx(alice, policy, false);
			c.env = allowAutoGc(c.env);
			c.db.setMeta("ephemeral_swept_at", "0");
			c.db.setMeta(GOLDEN_PRUNED_META_KEY, String(Number.MAX_SAFE_INTEGER));
			expect(await claimCommand.run(c)).toBe(0);
			return [AUTO_GC_META_KEY, AUTO_GC_NO_BOOT_META_KEY].map((k) => c.db.getMeta(k) !== undefined);
		};
		expect(await considered({ maxDevices: 2 })).toEqual([false, true]);
		expect(await considered({})).toEqual([true, false]);
	});

	test("an ssh caller (no org) is not held by the policy", async () => {
		const c = ctx(sshCarol, { exclusive: true, maxDevices: 0 });
		expect(await claimCommand.run(c)).toBe(0);
	});

	test("a local caller is not held by the policy", async () => {
		const c = ctx(undefined, { exclusive: true, maxDevices: 0 });
		expect(await claimCommand.run(c)).toBe(0);
	});
});
