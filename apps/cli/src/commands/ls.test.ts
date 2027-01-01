import { afterEach, describe, expect, test } from "bun:test";
import { HOST_OWNER_ENV, hostOwnerEnv } from "@delacour/warden-core/hosts/registry";
import { ownerTag, Store } from "@delacour/warden-core/store";
import type { Owner } from "@delacour/warden-core/types";
import { type TestContext, testContext } from "../testing";
import { lsCommand } from "./ls";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

const agent: Owner = { kind: "agent", sessionId: "abc", cwd: "/w", repo: "salient", worktree: "cowrie@main" };

describe("warden ls", () => {
	test("table with alive/stale state", async () => {
		ctx = testContext([], { now: () => 600_000 });
		ctx.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "U1", name: "warden-iphone-17-1" },
				owner: agent,
				ttlMs: 3_600_000,
				label: "e2e",
			},
			480_000
		);
		ctx.db.insertLease({ resource: { kind: "port", port: 8091 }, owner: agent, ttlMs: 1_000 }, 0);
		expect(await lsCommand.run(ctx)).toBe(0);
		const text = ctx.stdout.join("\n");
		expect(text).toContain("RESOURCE");
		expect(text).toContain("ios warden-iphone-17-1 (U1)");
		expect(text).toContain("alive");
		expect(text).toContain("stale");
		expect(text).toContain("salient/cowrie@main");
		expect(text).toContain("2m");
		expect(text).toContain("port 8091");
	});

	test("a lease on a physical phone is tagged", async () => {
		ctx = testContext([]);
		ctx.db.insertLease(
			{
				resource: { kind: "device", platform: "android", id: "R5CT", name: "Pixel", physical: { transport: "usb" } },
				owner: agent,
				ttlMs: 60_000,
			},
			ctx.now()
		);
		expect(await lsCommand.run(ctx)).toBe(0);
		expect(ctx.stdout.join("\n")).toContain("android Pixel (R5CT) [physical]");
	});

	test("--json", async () => {
		ctx = testContext(["--json"]);
		ctx.db.insertLease({ resource: { kind: "port", port: 1 }, owner: agent, ttlMs: 60_000 }, ctx.now());
		expect(await lsCommand.run(ctx)).toBe(0);
		const out = JSON.parse(ctx.stdout.join("\n"));
		expect(out.leases[0]).toMatchObject({ state: "alive", resource: { kind: "port", port: 1 } });
	});

	test("a lease from before the machine restarted is stale at once", async () => {
		ctx = testContext(["--json"]);
		const before = new Store(ctx.db.db, () => "bootsession:before");
		before.insertLease(
			{ resource: { kind: "port", port: 1 }, owner: agent, ttlMs: 60_000, pid: process.pid },
			ctx.now()
		);
		expect(await lsCommand.run(ctx)).toBe(0);
		expect(JSON.parse(ctx.stdout.join("\n")).leases[0]).toMatchObject({ state: "stale", endedByReboot: true });
	});

	test("empty", async () => {
		ctx = testContext([]);
		expect(await lsCommand.run(ctx)).toBe(0);
		expect(ctx.stdout.join("\n")).toContain("no leases");
	});
});

describe("warden ls with remote leases", () => {
	test("shows stop_reason for a hosted device warden cloud stopped", async () => {
		const { fakeServer } = await import("../remote/api.testing");
		const server = fakeServer();
		ctx = testContext(["--json"], { fetch: server.fetch });
		ctx.env = { ...ctx.env, WARDEN_API_URL: "https://api.test", WARDEN_TOKEN: server.token };
		server.devices.set("rd1", {
			id: "rd1",
			platform: "ios",
			status: "stopped",
			stopReason: "credits_exhausted",
			idleTimeoutS: 300,
			startedAt: "2026-10-30T00:00:00.000Z",
		});
		ctx.db.insertLease(
			{ resource: { kind: "remote-device", platform: "ios", id: "rd1", name: "iphone" }, owner: agent, ttlMs: 60_000 },
			ctx.now()
		);
		expect(await lsCommand.run(ctx)).toBe(0);
		expect(JSON.parse(ctx.stdout.join("\n")).leases[0]).toMatchObject({ stopReason: "credits_exhausted" });

		ctx.stdout.length = 0;
		ctx.argv = [];
		expect(await lsCommand.run(ctx)).toBe(0);
		expect(ctx.stdout.join("\n")).toContain("stop_reason: credits_exhausted");
	});

	test("local-only leases never call warden cloud", async () => {
		const { fakeServer } = await import("../remote/api.testing");
		const server = fakeServer();
		ctx = testContext([], { fetch: server.fetch });
		ctx.db.insertLease({ resource: { kind: "port", port: 1 }, owner: agent, ttlMs: 60_000 }, ctx.now());
		expect(await lsCommand.run(ctx)).toBe(0);
		expect(server.calls).toEqual([]);
	});
});

describe("warden ls served over __host-serve", () => {
	const alice: Owner = { kind: "host", machineId: "m1", user: "alice", org: "o1" };
	const bob: Owner = { kind: "host", machineId: "m1", user: "bob", org: "o1" };
	const aliceSsh: Owner = { kind: "host", machineId: "m1", user: "alice" };

	function served(argv: string[]): TestContext {
		const c = testContext(argv);
		c.env[HOST_OWNER_ENV] = hostOwnerEnv({ kind: "host", machineId: "m1", user: "alice", org: "o1" });
		const owners: Owner[] = [alice, bob, aliceSsh, agent, { kind: "user", pid: 4242, cwd: "/home/x", repo: "r" }];
		owners.forEach((owner, i) => {
			c.db.insertLease({ resource: { kind: "port", port: 100 + i }, owner, ttlMs: 60_000, pid: 4242 }, c.now());
		});
		return c;
	}

	test("--json marks the caller's leases as theirs and shows every other owner as a short stable hash", async () => {
		ctx = served(["--json"]);
		expect(await lsCommand.run(ctx)).toBe(0);
		const out: { leases: { resource: { port: number }; owner: unknown; mine: boolean; pid?: number }[] } = JSON.parse(
			ctx.stdout.join("\n")
		);
		const byPort = new Map(out.leases.map((l) => [l.resource.port, l]));
		expect(byPort.get(100)).toMatchObject({ mine: true, owner: alice });
		const others = [101, 102, 103, 104].map((p) => byPort.get(p));
		for (const lease of others) {
			expect(lease?.mine).toBe(false);
			expect(lease?.owner).toEqual({ kind: "other", id: expect.stringMatching(/^[0-9a-f]{12}$/) });
			expect(lease?.pid).toBeUndefined();
		}
		expect(byPort.get(101)?.owner).toEqual({ kind: "other", id: ownerTag(bob, ctx.db.ownerTagSalt()) });
		expect(byPort.get(102)?.owner).toEqual({ kind: "other", id: ownerTag(aliceSsh, ctx.db.ownerTagSalt()) });
		// Lease ids and owner hashes are random hex, which can contain "abc" or "4242" by chance; the owner
		// hashes are pinned above, so scan everything else for the raw owner fields.
		const foreign = JSON.stringify(others.map((lease) => ({ ...lease, id: undefined, owner: undefined })));
		for (const raw of ["bob", "alice", "m1", "o1", "abc", "salient", "cowrie", "/w", "/home/x", "4242"]) {
			expect(foreign).not.toContain(raw);
		}
	});

	test("the table hides other owners too", async () => {
		ctx = served([]);
		expect(await lsCommand.run(ctx)).toBe(0);
		const text = ctx.stdout.join("\n");
		expect(text).toContain("host alice@m1");
		expect(text).toContain(ownerTag(bob, ctx.db.ownerTagSalt()));
		// Lease ids and owner tags are random hex, which can contain "abc" by chance.
		const withoutIds = text.replaceAll(/\bl_[0-9a-f]{12}\b/g, "").replaceAll(/\bother [0-9a-f]{12}\b/g, "");
		for (const raw of ["bob", "abc", "salient", "/home/x", "pid 4242"]) expect(withoutIds).not.toContain(raw);
	});

	test("a host owner value that does not parse still redacts every owner (fail closed)", async () => {
		ctx = served(["--json"]);
		ctx.env[HOST_OWNER_ENV] = '{"machineId":"m1","user":"has space"}';
		expect(await lsCommand.run(ctx)).toBe(0);
		const out: { leases: { owner: { kind: string }; mine: boolean }[] } = JSON.parse(ctx.stdout.join("\n"));
		expect(out.leases).toHaveLength(5);
		for (const lease of out.leases) {
			expect(lease.mine).toBe(false);
			expect(lease.owner.kind).toBe("other");
		}
	});

	test("run locally (no host owner), --json keeps today's shape", async () => {
		ctx = testContext(["--json"]);
		ctx.db.insertLease({ resource: { kind: "port", port: 1 }, owner: bob, ttlMs: 60_000 }, ctx.now());
		expect(await lsCommand.run(ctx)).toBe(0);
		const lease = JSON.parse(ctx.stdout.join("\n")).leases[0];
		expect(lease.owner).toEqual(bob);
		expect("mine" in lease).toBe(false);
	});
});
