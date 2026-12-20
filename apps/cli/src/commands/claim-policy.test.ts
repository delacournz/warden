import { afterEach, describe, expect, test } from "bun:test";
import { HOST_OWNER_ENV, hostOwnerEnv } from "@delacour/warden-core/hosts/registry";
import type { HostOwner } from "@delacour/warden-core/types";
import { POLICY_META } from "../hosts/policy";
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

function ctx(caller: HostOwner | undefined, policy: object): TestContext {
	const c = testContext(["ios", "--json", "--no-wait"], {
		exec: fakeSimctl([wardenSim(1, "Booted"), wardenSim(2, "Booted")]),
	});
	ctxs.push(c);
	if (caller !== undefined) c.env[HOST_OWNER_ENV] = hostOwnerEnv(caller);
	c.db.setMeta(
		POLICY_META,
		JSON.stringify({ maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false, ...policy })
	);
	c.db.insertLease(
		{ resource: { kind: "device", platform: "ios", id: "U1", name: "warden-iphone-17-1" }, owner: bob, ttlMs: 600_000 },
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

	test("device cap: a relay caller at the cap ends NO_CAPACITY (exit 7) once --wait is spent", async () => {
		const c = ctx(alice, { maxDevices: 1 });
		expect(await claimCommand.run(c)).toBe(7);
		expect(JSON.parse(c.stdout.join("\n")).error.code).toBe("NO_CAPACITY");
	});

	test("a repeat of an earlier claim (same --idempotency-key) at the cap returns its leases, not NO_CAPACITY", async () => {
		const first = ctx(alice, { maxDevices: 2 });
		first.argv.push("--idempotency-key", "k1");
		expect(await claimCommand.run(first)).toBe(0);
		const again = testContext(["ios", "--json", "--no-wait", "--idempotency-key", "k1"], {
			exec: fakeSimctl([wardenSim(1, "Booted"), wardenSim(2, "Booted")]),
			store: first.store,
			now: first.now,
		});
		ctxs.push(again);
		again.env[HOST_OWNER_ENV] = hostOwnerEnv(alice);
		expect(await claimCommand.run(again)).toBe(0);
		expect(JSON.parse(again.stdout.join("\n")).leases[0].action).toBe("reuse");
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
