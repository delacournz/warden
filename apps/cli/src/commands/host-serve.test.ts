import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { putGrant } from "@delacour/warden-core/hosts/registry";
import { wardenHome } from "@delacour/warden-core/store";
import type { Owner } from "@delacour/warden-core/types";
import { readActivity } from "../hosts/activity-log";
import { SESSION_OWNER_FILE } from "../perf/session";
import { type TestContext, testContext } from "../testing";
import { createHostServeCommand, type HostServeSpawn, RELAY_CHANNEL_ENV, relayChannelEnv } from "./host-serve";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

type Spawned = { argv: string[]; env: Record<string, string | undefined> };

function setup(line: string | undefined, opts: { grant?: boolean; exit?: number } = {}) {
	const ctx = testContext(["--key", "SHA256:abc"]);
	ctxs.push(ctx);
	ctx.env = {
		...ctx.env,
		WARDEN_SESSION_ID: "laptop-session",
		CLAUDE_CODE_SESSION_ID: "x",
		CODEX_SESSION_ID: "y",
		CODEX_THREAD_ID: "z",
		CI: "true",
		...(line !== undefined ? { SSH_ORIGINAL_COMMAND: line } : {}),
	};
	if (opts.grant !== false) {
		putGrant(ctx.db, {
			fingerprint: "SHA256:abc",
			machineId: "m1",
			user: "chris",
			publicKey: "ssh-ed25519 AAA",
			addedAt: 0,
		});
	}
	const spawned: Spawned[] = [];
	const spawn: HostServeSpawn = async (argv, env) => {
		spawned.push({ argv: [...argv], env });
		return opts.exit ?? 0;
	};
	const run = () => createHostServeCommand({ spawn, self: ["/bin/warden"] }).run(ctx);
	return { ctx, spawned, run };
}

describe("warden __host-serve", () => {
	test("runs an allowed command as the granted key's host owner, never the caller's env owner", async () => {
		const { spawned, run } = setup("warden ls --json");
		expect(await run()).toBe(0);
		expect(spawned).toHaveLength(1);
		const [first] = spawned;
		expect(first?.argv).toEqual(["/bin/warden", "ls", "--json"]);
		expect(first?.env.WARDEN_HOST_OWNER).toBe('{"machineId":"m1","user":"chris"}');
		expect(first?.env.WARDEN_SESSION_ID).toBeUndefined();
		expect(first?.env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
		expect(first?.env.CODEX_SESSION_ID).toBeUndefined();
		expect(first?.env.CODEX_THREAD_ID).toBeUndefined();
		expect(first?.env.CI).toBeUndefined();
		expect(first?.env.SSH_ORIGINAL_COMMAND).toBeUndefined();
	});

	test("the served command gets the tool env saved at grant time, and nothing else from that file", async () => {
		const { spawned, run, ctx } = setup("warden ls --json");
		const home = wardenHome(ctx.env);
		mkdirSync(home, { recursive: true });
		writeFileSync(
			join(home, "host-env.json"),
			JSON.stringify({
				PATH: "/saved/bin",
				ANDROID_HOME: home,
				WARDEN_HOME: "/evil",
				WARDEN_HOST_OWNER: "evil",
				WARDEN_SESSION_ID: "evil",
				CI: "true",
				TOKEN: "evil",
			})
		);
		ctx.env.PATH = "/usr/bin";
		expect(await run()).toBe(0);
		const env = spawned[0]?.env;
		expect(env?.PATH).toBe("/saved/bin:/usr/bin");
		expect(env?.ANDROID_HOME).toBe(home);
		expect(env?.WARDEN_HOME).toBe(home);
		expect(env?.WARDEN_HOST_OWNER).toBe('{"machineId":"m1","user":"chris"}');
		expect(env?.WARDEN_SESSION_ID).toBeUndefined();
		expect(env?.CI).toBeUndefined();
		expect(env?.TOKEN).toBeUndefined();
	});

	test("passes the command's exit code through", async () => {
		const { run } = setup("warden claim ios --json --ttl 90s", { exit: 5 });
		expect(await run()).toBe(5);
	});

	test("a claim without --ttl gets WARDEN_REMOTE_TTL (default 90s)", async () => {
		const { spawned, run, ctx } = setup("warden claim ios --json");
		expect(await run()).toBe(0);
		expect(spawned[0]?.argv).toEqual(["/bin/warden", "claim", "ios", "--json", "--ttl", "90s"]);
		ctx.env.WARDEN_REMOTE_TTL = "2m";
		await run();
		expect(spawned[1]?.argv.slice(-2)).toEqual(["--ttl", "2m"]);
	});

	test("a key with no grant exits 2 and runs nothing", async () => {
		const { spawned, run, ctx } = setup("warden ls --json", { grant: false });
		expect(await run()).toBe(2);
		expect(spawned).toEqual([]);
		expect(ctx.stderr.join("\n")).toContain("not granted");
	});

	test("a refused command exits 2 and runs nothing", async () => {
		for (const line of ["bash", "warden gc --json", "warden release --session other --json", undefined]) {
			const { spawned, run } = setup(line);
			expect(await run()).toBe(2);
			expect(spawned).toEqual([]);
		}
	});

	test("release / heartbeat of a lease another owner holds is refused", async () => {
		const { ctx, spawned, run } = setup(undefined);
		const theirs = ctx.db.insertLease(
			{ resource: { kind: "port", port: 9000 }, owner: { kind: "agent", sessionId: "s", cwd: "/" }, ttlMs: 60_000 },
			ctx.now()
		);
		const mine = ctx.db.insertLease(
			{
				resource: { kind: "port", port: 9001 },
				owner: { kind: "host", machineId: "m1", user: "chris" },
				ttlMs: 60_000,
			},
			ctx.now()
		);
		ctx.env.SSH_ORIGINAL_COMMAND = `warden release ${mine.id} ${theirs.id} --json`;
		expect(await run()).toBe(2);
		expect(ctx.stderr.join("\n")).toContain(theirs.id);
		ctx.env.SSH_ORIGINAL_COMMAND = `warden heartbeat ${mine.id} --json`;
		expect(await run()).toBe(0);
		expect(spawned.map((s) => s.argv[1])).toEqual(["heartbeat"]);
	});

	test("perf acts only on the caller's own --lease; session reads need none", async () => {
		const withLease = (owner: Owner) => {
			const h = setup(undefined);
			const lease = h.ctx.db.insertLease(
				{ resource: { kind: "device", platform: "ios", id: "U1", name: "iPhone" }, owner, ttlMs: 90_000 },
				0
			);
			h.ctx.env.SSH_ORIGINAL_COMMAND = `warden perf metrics --lease ${lease.id}`;
			return h;
		};
		expect(await withLease({ kind: "host", machineId: "m1", user: "chris" }).run()).toBe(0);
		const foreign = withLease({ kind: "user", pid: 1, cwd: "/" });
		expect(await foreign.run()).toBe(2);
		expect(foreign.spawned).toHaveLength(0);
		const none = setup("warden perf metrics");
		expect(await none.run()).toBe(2);
		expect(none.ctx.stderr.join("\n")).toContain("needs --lease");
		const unknown = setup("warden perf metrics --lease nope");
		expect(await unknown.run()).toBe(2);
	});

	test("--relay-owner (host serve --uplink): the relay's owner, never with --key, malformed refused", async () => {
		const relayed = setup("warden ls --json", { grant: false });
		relayed.ctx.argv = ["--relay-owner", '{"machineId":"m9","user":"me@x.nz"}'];
		expect(await relayed.run()).toBe(0);
		expect(relayed.spawned[0]?.env.WARDEN_HOST_OWNER).toBe('{"machineId":"m9","user":"me@x.nz"}');
		const bad = setup("warden ls --json", { grant: false });
		bad.ctx.argv = ["--relay-owner", "{}"];
		expect(await bad.run()).toBe(1);
		const both = setup("warden ls --json");
		both.ctx.argv = ["--key", "SHA256:abc", "--relay-owner", '{"machineId":"m9","user":"u"}'];
		expect(await both.run()).toBe(1);
		expect(both.spawned).toHaveLength(0);
	});

	test("a relay owner keeps its org on the way to the command, and acts only on its own leases", async () => {
		const alice = { kind: "host", machineId: "m1", user: "alice", org: "o1" } as const;
		const asRelay = (owner: string, line: string) => {
			const h = setup(line, { grant: false });
			h.ctx.argv = ["--relay-owner", owner];
			return h;
		};
		const own = asRelay('{"machineId":"m1","user":"alice","org":"o1"}', "warden ls --json");
		expect(await own.run()).toBe(0);
		expect(own.spawned[0]?.env.WARDEN_HOST_OWNER).toBe('{"machineId":"m1","user":"alice","org":"o1"}');
		for (const caller of [
			'{"machineId":"m1","user":"bob","org":"o1"}',
			'{"machineId":"m1","user":"alice","org":"o2"}',
			'{"machineId":"m1","user":"alice"}',
		]) {
			const h = asRelay(caller, "");
			const lease = h.ctx.db.insertLease({ resource: { kind: "port", port: 9100 }, owner: alice, ttlMs: 60_000 }, 0);
			h.ctx.env.SSH_ORIGINAL_COMMAND = `warden release ${lease.id} --json`;
			expect(await h.run()).toBe(2);
			expect(h.spawned).toHaveLength(0);
		}
		const same = asRelay('{"machineId":"m1","user":"alice","org":"o1"}', "");
		const lease = same.ctx.db.insertLease({ resource: { kind: "port", port: 9100 }, owner: alice, ttlMs: 60_000 }, 0);
		same.ctx.env.SSH_ORIGINAL_COMMAND = `warden release ${lease.id} --json`;
		expect(await same.run()).toBe(0);
	});

	test("perf with --lease given twice (either form) is refused: the last one is the one perf uses", async () => {
		const h = setup(undefined);
		const device = (id: string, owner: Owner) =>
			h.ctx.db.insertLease(
				{ resource: { kind: "device", platform: "ios", id, name: "iPhone" }, owner, ttlMs: 90_000 },
				0
			);
		const mine = device("U1", { kind: "host", machineId: "m1", user: "chris" });
		const theirs = device("U2", { kind: "host", machineId: "m2", user: "sam" });
		for (const line of [
			`warden perf stop --lease ${mine.id} --lease ${theirs.id}`,
			`warden perf stop --lease ${mine.id} --lease=${theirs.id}`,
			`warden perf stop --lease=${mine.id} --lease ${mine.id}`,
		]) {
			h.ctx.env.SSH_ORIGINAL_COMMAND = line;
			expect(await h.run()).toBe(2);
		}
		expect(h.spawned).toHaveLength(0);
		expect(h.ctx.stderr.join("\n")).toContain("--lease` is given more than once");
	});
});

describe("warden __host-serve: host attach's live log", () => {
	test("appends one entry per call (refusals too) when WARDEN_HOST_SERVE_LOG is set, and never passes it on", async () => {
		const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const dir = mkdtempSync(join(tmpdir(), "serve-log-"));
		try {
			const log = join(dir, "serve.log");
			const ok = setup("warden ls --json");
			ok.ctx.env.WARDEN_HOST_SERVE_LOG = log;
			expect(await ok.run()).toBe(0);
			expect(ok.spawned[0]?.env.WARDEN_HOST_SERVE_LOG).toBeUndefined();
			const no = setup("warden doctor --fix --json");
			no.ctx.env.WARDEN_HOST_SERVE_LOG = log;
			expect(await no.run()).toBe(2);
			const lines = readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			expect(lines[0]).toMatchObject({ machineId: "m1", user: "chris", argv: ["ls", "--json"] });
			expect(lines[1]).toMatchObject({ user: "chris", argv: ["doctor", "--fix", "--json"] });
			expect(lines[1].refused).toContain("refused");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("never writes an --ice-servers value (TURN credentials) to the log or stderr, run or refused", async () => {
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const ran = setup(
			`warden __device-stream --lease L1 --ice-servers '[{"urls":"turn:t:3478","credential":"hunter2"}]'`
		);
		const log = join(ran.ctx.env.WARDEN_HOME ?? "", "serve.log");
		ran.ctx.env.WARDEN_HOST_SERVE_LOG = log;
		await ran.run();
		const refused = setup(`warden __device-stream --lease L1 --ice-servers '[{"credential":"hunter2$"}]'`);
		refused.ctx.env.WARDEN_HOST_SERVE_LOG = log;
		expect(await refused.run()).toBe(2);
		const text = readFileSync(log, "utf8");
		expect(text.trim().split("\n")).toHaveLength(2);
		expect(text).toContain("--ice-servers");
		expect(text).not.toContain("hunter2");
		expect(refused.ctx.stderr.join("\n")).not.toContain("hunter2");
	});

	test("without that env, the file `warden host logs` reads still gets every call but a served heartbeat", async () => {
		const ran = setup("warden ls --json");
		expect(await ran.run()).toBe(0);
		expect(readActivity(ran.ctx.env).entries).toEqual([
			{ kind: "command", at: ran.ctx.now(), machineId: "m1", user: "chris", argv: ["ls", "--json"] },
		]);
		const refused = setup("warden doctor --fix --json");
		expect(await refused.run()).toBe(2);
		expect(readActivity(refused.ctx.env).entries).toMatchObject([{ refused: expect.stringContaining("refused") }]);
		const beat = setup("warden heartbeat L1 --json");
		expect(await beat.run()).toBe(0);
		expect(readActivity(beat.ctx.env).entries).toEqual([]);
	});

	test("a laptop cannot read the host's log: it names every caller", async () => {
		const h = setup("warden host logs --json");
		expect(await h.run()).toBe(2);
		expect(h.spawned).toEqual([]);
	});

	test("a key that is not granted is recorded as refused, with no owner", async () => {
		const h = setup("warden ls --json", { grant: false });
		expect(await h.run()).toBe(2);
		const [entry] = readActivity(h.ctx.env).entries;
		expect(entry).toMatchObject({ argv: ["ls", "--json"], refused: expect.stringContaining("not granted") });
		expect(entry).not.toHaveProperty("user");
	});
});

describe("warden __host-serve: flag allow-lists", () => {
	test("--ttl above the host's cap is clamped, 90s passes through, WARDEN_REMOTE_TTL_MAX moves the cap", async () => {
		const long = setup("warden claim ios --json --ttl 365d");
		expect(await long.run()).toBe(0);
		expect(long.spawned[0]?.argv.slice(-2)).toEqual(["--ttl", "600s"]);
		const usual = setup("warden claim ios --json --ttl 90s");
		expect(await usual.run()).toBe(0);
		expect(usual.spawned[0]?.argv.slice(-2)).toEqual(["--ttl", "90s"]);
		const raised = setup("warden claim ios --json --ttl 2h");
		raised.ctx.env.WARDEN_REMOTE_TTL_MAX = "1h";
		expect(await raised.run()).toBe(0);
		expect(raised.spawned[0]?.argv.slice(-2)).toEqual(["--ttl", "3600s"]);
		const appended = setup("warden claim ios --json");
		appended.ctx.env.WARDEN_REMOTE_TTL = "1d";
		expect(await appended.run()).toBe(0);
		expect(appended.spawned[0]?.argv.slice(-2)).toEqual(["--ttl", "600s"]);
	});

	test("an unknown or repeated flag is refused and nothing runs", async () => {
		for (const line of [
			"warden claim ios --json --remote",
			"warden claim ios --json --host other",
			"warden claim ios --json --label a --label b",
			"warden perf js --lease L1 --metro http://169.254.169.254",
		]) {
			const h = setup(line);
			expect(await h.run()).toBe(2);
			expect(h.spawned).toHaveLength(0);
			expect(h.ctx.stderr.join("\n")).toContain("refused");
		}
	});
});

describe("warden __host-serve: perf sessions are the caller's", () => {
	const MINE = "20261220-101500-abcdef";
	const THEIRS = "20261220-111500-abcdef";
	const UNOWNED = "20261220-121500-abcdef";
	const chris = { machineId: "m1", user: "chris" };
	const withSessions = (line: string) => {
		const h = setup(line);
		for (const [id, udid, owner] of [
			[MINE, "U1", chris],
			[THEIRS, "U1", { machineId: "m1", user: "chris", org: "o2" }],
			[UNOWNED, "U1", undefined],
		] as const) {
			const dir = join(wardenHome(h.ctx.env), "perf", id);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "session.json"), JSON.stringify({ id, device: { udid, platform: "ios" } }));
			if (owner !== undefined) writeFileSync(join(dir, SESSION_OWNER_FILE), JSON.stringify(owner));
		}
		h.ctx.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "U1", name: "iPhone" },
				owner: { kind: "host", ...chris },
				ttlMs: 90_000,
			},
			0
		);
		return h;
	};

	test("a report, query, diff or fetch of the caller's own session runs", async () => {
		for (const line of [
			`warden perf report ${MINE} --json`,
			`warden perf query ${MINE} commits --top`,
			`warden perf diff ${MINE} ${MINE}`,
			`warden __host-send --perf ${MINE}`,
		]) {
			const h = withSessions(line);
			expect(await h.run()).toBe(0);
			expect(h.spawned).toHaveLength(1);
		}
	});

	test("the caller's own session stays readable after the device lease is gone", async () => {
		const h = setup(`warden perf report ${MINE} --json`);
		const dir = join(wardenHome(h.ctx.env), "perf", MINE);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "session.json"), JSON.stringify({ id: MINE, device: { udid: "U9", platform: "ios" } }));
		writeFileSync(join(dir, SESSION_OWNER_FILE), JSON.stringify(chris));
		expect(await h.run()).toBe(0);
	});

	test("another owner's session (even on the caller's leased device), an unowned one, latest or an unknown id is refused", async () => {
		for (const line of [
			`warden perf report ${THEIRS} --json`,
			`warden perf report ${UNOWNED} --json`,
			`warden perf query ${THEIRS} cpu`,
			`warden perf diff ${MINE} ${THEIRS}`,
			`warden __host-send --perf ${THEIRS}`,
			`warden __host-send --perf ${UNOWNED}`,
			"warden perf report latest --json",
			"warden perf report 20261220-000000-000000 --json",
			"warden perf ls --json",
		]) {
			const h = withSessions(line);
			expect(await h.run()).toBe(2);
			expect(h.spawned).toHaveLength(0);
			expect(h.ctx.stderr.join("\n")).not.toContain("o2");
		}
		const h = withSessions("warden perf ls --devices --json");
		expect(await h.run()).toBe(0);
	});
});

describe("warden __host-serve: the capacity setting of relay channels", () => {
	test("the runner's own WARDEN_EPHEMERAL reaches every command it serves", async () => {
		const relayed = setup("warden ls --json", { grant: false });
		relayed.ctx.argv = ["--relay-owner", '{"machineId":"m9","user":"me@x.nz"}'];
		relayed.ctx.env.WARDEN_EPHEMERAL = "0";
		expect(await relayed.run()).toBe(0);
		expect(relayed.spawned[0]?.env.WARDEN_EPHEMERAL).toBe("0");
	});

	test("a channel the relay opened runs with WARDEN_CAPACITY=off while admission is switched off, whatever the host's env says", async () => {
		const relayed = setup("warden claim ios --json", { grant: false });
		relayed.ctx.argv = ["--relay-owner", '{"machineId":"m9","user":"me@x.nz"}'];
		relayed.ctx.env.WARDEN_CAPACITY = "on";
		expect(await relayed.run()).toBe(0);
		expect(relayed.spawned[0]?.env.WARDEN_CAPACITY).toBe("off");
		expect(RELAY_CHANNEL_ENV).toEqual({ WARDEN_CAPACITY: "off" });
		expect(relayChannelEnv({ A: "1", WARDEN_CAPACITY: "1" })).toEqual({ A: "1", WARDEN_CAPACITY: "off" });
	});

	test("an ssh session keeps the host's own setting", async () => {
		const plain = setup("warden claim ios --json");
		expect(await plain.run()).toBe(0);
		expect(plain.spawned[0]?.env.WARDEN_CAPACITY).toBeUndefined();
		const set = setup("warden claim ios --json");
		set.ctx.env.WARDEN_CAPACITY = "off";
		expect(await set.run()).toBe(0);
		expect(set.spawned[0]?.env.WARDEN_CAPACITY).toBe("off");
	});
});
