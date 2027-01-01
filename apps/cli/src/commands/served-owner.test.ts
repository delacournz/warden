import { afterEach, describe, expect, test } from "bun:test";
import { HOST_OWNER_ENV, hostOwnerEnv } from "@delacour/warden-core/hosts/registry";
import { ownerKey, ownerTag } from "@delacour/warden-core/store";
import type { HostOwner, Owner } from "@delacour/warden-core/types";
import { ok } from "@delacour/warden-types/result";
import { checkHostCommand, HOST_COMMANDS } from "../hosts/allowlist";
import { fakeSimctl, wardenSim } from "../simctl.testing";
import { type TestContext, testContext } from "../testing";
import { claimCommand } from "./claim";
import { createDoctorCommand } from "./doctor";
import { createHostServeCommand } from "./host-serve";
import { portCommand } from "./port";
import { queueCommand } from "./queue";

/**
 * A remote caller (a command run by `__host-serve`, `WARDEN_HOST_OWNER` set) never reads another owner's raw ids in
 * stdout, stderr or a JSON error: only the short hash `ls --json` shows.
 */

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

const alice: HostOwner = { kind: "host", machineId: "mach-alice-1", user: "user-alice-1", org: "org-shared-1" };
const bob: HostOwner = { kind: "host", machineId: "mach-bob-2", user: "user-bob-2", org: "org-bob-2" };
const agent: Owner = {
	kind: "agent",
	sessionId: "sess-local-3",
	cwd: "/Users/admin/secret",
	repo: "repo-x",
	worktree: "wt-y",
};
const RAW = ["mach-bob-2", "user-bob-2", "org-bob-2", "sess-local-3", "/Users/admin/secret", "repo-x", "wt-y"];

function served(argv: string[], exec?: TestContext["exec"]): TestContext {
	const c = testContext(argv, exec ? { exec } : {});
	ctxs.push(c);
	c.env[HOST_OWNER_ENV] = hostOwnerEnv(alice);
	return c;
}

function expectNoRaw(c: TestContext): void {
	const all = [...c.stdout, ...c.stderr].join("\n");
	for (const raw of RAW) expect(all).not.toContain(raw);
}

describe("another owner, as a remote caller sees it", () => {
	test("claim refused because another owner holds every device: no raw id in stdout, stderr or the JSON error", async () => {
		const c = served(["ios", "--json", "--no-wait", "--max", "1"], fakeSimctl([wardenSim(1, "Booted")]));
		c.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "U1", name: "warden-iphone-17-1" },
				owner: bob,
				ttlMs: 600_000,
			},
			c.now()
		);
		expect(await claimCommand.run(c)).not.toBe(0);
		const out = JSON.parse(c.stdout.join("\n"));
		expect(out.ok).toBe(false);
		expectNoRaw(c);
	});

	test("release of another owner's lease through __host-serve is refused without naming them", async () => {
		const c = testContext(["--relay-owner", hostOwnerEnv(alice)]);
		ctxs.push(c);
		const theirs = c.db.insertLease({ resource: { kind: "port", port: 9300 }, owner: bob, ttlMs: 60_000 }, c.now());
		const local = c.db.insertLease({ resource: { kind: "port", port: 9301 }, owner: agent, ttlMs: 60_000 }, c.now());
		c.env.SSH_ORIGINAL_COMMAND = `warden release ${theirs.id} ${local.id} --json`;
		const spawned: string[][] = [];
		const run = createHostServeCommand({
			spawn: async (argv) => {
				spawned.push([...argv]);
				return 0;
			},
			self: ["/w"],
		});
		expect(await run.run(c)).toBe(2);
		expect(spawned).toEqual([]);
		expectNoRaw(c);
	});

	test("port release of another owner's port names them only by hash", async () => {
		const c = served(["release", "9400", "--json"]);
		c.db.insertLease({ resource: { kind: "port", port: 9400 }, owner: bob, ttlMs: 60_000 }, c.now());
		c.db.insertLease({ resource: { kind: "port", port: 9400 + 1 }, owner: agent, ttlMs: 60_000 }, c.now());
		expect(await portCommand.run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain(`other ${ownerTag(bob, c.db.ownerTagSalt())}`);
		expectNoRaw(c);
		const ls = served(["ls", "--json"]);
		ls.db.insertLease({ resource: { kind: "port", port: 9402 }, owner: agent, ttlMs: 60_000 }, ls.now());
		expect(await portCommand.run(ls)).toBe(0);
		expectNoRaw(ls);
	});

	test("queue --json shows other owners' waiting claims by hash, the caller's own as itself", async () => {
		const c = served(["--json"]);
		const entry = (id: string, owner: Owner, pid?: number) =>
			c.db.enqueue({
				id,
				platform: "ios",
				profile: "iphone-17",
				units: 1,
				priority: 10,
				enqueuedAt: c.now(),
				heartbeatAt: c.now(),
				owner,
				...(pid !== undefined ? { pid } : {}),
			});
		entry("q_bob", bob);
		entry("q_agent", agent, process.pid);
		entry("q_alice", alice);
		expect(await queueCommand.run(c)).toBe(0);
		const text = c.stdout.join("\n");
		expect(text).toContain(`other ${ownerTag(bob, c.db.ownerTagSalt())}`);
		expect(text).toContain("user-alice-1");
		expectNoRaw(c);
	});

	test("doctor --leases --json hashes another owner's key; the host admin running it locally sees it raw", async () => {
		const deps = {
			inventory: async () => ok([]),
			pidAlive: () => false,
			markerFs: { readText: () => undefined, writeText: () => {}, isDir: () => false },
		};
		const seed = (c: TestContext) =>
			c.db.db
				.query(
					"INSERT INTO claim_keys (owner_key, key, claim_id, platform, profile, count, ready, created_at) VALUES (?, 'k', 'c_gone', 'ios', 'p', 1, 1, 0)"
				)
				.run(ownerKey(bob));
		const doctor = () =>
			createDoctorCommand({
				helper: {} as never,
				fetch: async () => {
					throw new Error("no fetch");
				},
				leases: deps,
			});
		const remote = served(["--leases", "--json"]);
		seed(remote);
		await doctor().run(remote);
		expect(remote.stdout.join("\n")).toContain(`other ${ownerTag(bob, remote.db.ownerTagSalt())}`);
		expectNoRaw(remote);
		const local = testContext(["--leases", "--json"]);
		ctxs.push(local);
		seed(local);
		await doctor().run(local);
		expect(local.stdout.join("\n")).toContain("user-bob-2");
	});
});

/**
 * Every message naming a lease owner goes through `describeOwnerFor` / `ownerLocationFor` (owner-view.ts), except in
 * files no `__host-serve` command reaches. A new bare call fails here until it is routed, or listed with its reason.
 * (`owner-view.test.ts` holds packages/core to the same rule.)
 */
const LOCAL_ONLY: Record<string, string> = {
	"apps/cli/src/commands/devices.ts": "`devices` is not on the host allowlist",
	"apps/cli/src/commands/sims.ts": "`sims` is not on the host allowlist",
	"apps/cli/src/commands/sim.ts": "`sim` is not on the host allowlist",
	"apps/cli/src/commands/check.ts": "`check` is not on the host allowlist",
	"apps/cli/src/commands/release.ts": "only the interactive picker, which --json (required on a host) never reaches",
	"apps/cli/src/e2e/warm-connect.ts": "`e2e` is not on the host allowlist",
	"apps/cli/src/agent-ui/status.ts": "`ui status` runs on the laptop",
	"apps/cli/src/agent-ui/close.ts": "`ui close` runs on the laptop; only a local caller borrows a lease",
	"apps/cli/src/agent-ui/device.ts": "describes a host lease on the laptop that holds it",
};

test("no bare describeOwner / ownerLocation outside files a remote caller never reaches", async () => {
	const src = new URL("../", import.meta.url).pathname;
	const found: string[] = [];
	for await (const rel of new Bun.Glob("**/*.ts").scan(src)) {
		if (/\.(test|testing)\.ts$/.test(rel)) continue;
		const text = await Bun.file(`${src}${rel}`).text();
		if (/\b(describeOwner|ownerLocation)\(/.test(text)) found.push(`apps/cli/src/${rel}`);
	}
	expect(found.sort()).toEqual(Object.keys(LOCAL_ONLY).sort());
});

/**
 * The commands `LOCAL_ONLY` rests on being unserved: each reason that opens with a backticked command, plus the command a
 * file's directory belongs to (`agent-ui/` is `ui`, `e2e/` is `e2e`). `release.ts` rests on `--json` instead.
 */
const DIR_COMMAND: Record<string, string> = { "agent-ui": "ui", e2e: "e2e" };

function unservedByLocalOnly(): { names: Set<string>; unclassified: string[] } {
	const names = new Set<string>();
	const unclassified: string[] = [];
	for (const [file, reason] of Object.entries(LOCAL_ONLY)) {
		const named = /^`([a-z][a-z0-9-]*)[ `]/.exec(reason)?.[1];
		const dir = DIR_COMMAND[file.split("/")[3] ?? ""];
		if (named !== undefined) names.add(named);
		if (dir !== undefined) names.add(dir);
		if (named === undefined && dir === undefined && file !== "apps/cli/src/commands/release.ts")
			unclassified.push(file);
	}
	return { names, unclassified };
}

describe("what LOCAL_ONLY rests on stays true", () => {
	test("every LOCAL_ONLY entry names the unserved command it rests on", () => {
		const { names, unclassified } = unservedByLocalOnly();
		expect(unclassified).toEqual([]);
		expect(names.has("ui")).toBe(true);
		expect(names.has("e2e")).toBe(true);
	});

	test("no command a LOCAL_ONLY file belongs to is in the served-command table", () => {
		const served = new Set<string>(HOST_COMMANDS);
		for (const name of unservedByLocalOnly().names) {
			expect({ name, served: served.has(name) }).toEqual({ name, served: false });
			expect({ name, allowed: checkHostCommand(`warden ${name} --json`).success }).toEqual({ name, allowed: false });
		}
	});

	test("__host-serve refuses each of them and spawns nothing", async () => {
		for (const name of unservedByLocalOnly().names) {
			const c = testContext(["--relay-owner", hostOwnerEnv(alice)]);
			ctxs.push(c);
			c.env.SSH_ORIGINAL_COMMAND = `warden ${name} --json`;
			const spawned: string[][] = [];
			const run = createHostServeCommand({
				spawn: async (argv) => {
					spawned.push([...argv]);
					return 0;
				},
				self: ["/w"],
			});
			expect({ name, code: await run.run(c) }).toEqual({ name, code: 2 });
			expect(spawned).toEqual([]);
		}
	});

	test("release over a host needs --json, so its interactive picker is never reached", () => {
		expect(checkHostCommand("warden release L1").success).toBe(false);
		expect(checkHostCommand("warden release L1 --json").success).toBe(true);
	});
});
