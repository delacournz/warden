import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { getInstall, listBuilds, recordInstall } from "./builds/cache";
import { FAR_RELEASE_BACKOFF_MS, FAR_RELEASE_GIVE_UP_MS, FAR_RELEASE_SEND_MS } from "./far-releases";
import { isLeaseAlive } from "./liveness";
import {
	HOST_OWNER_KEY_MIGRATION,
	MIGRATIONS,
	openStore,
	ownerKey,
	ownerTag,
	QUEUE_TTL_MS,
	Store,
	wardenHome,
} from "./store";
import { type FarResource, type Owner, type QueueEntry, type Resource, sameOwner } from "./types";

let dir: string;
let store: Store;
const owner: Owner = { kind: "agent", sessionId: "s1", cwd: "/tmp" };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "warden-store-"));
	store = openStore(join(dir, "warden.db"));
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("wardenHome", () => {
	test("WARDEN_HOME overrides ~/.warden", () => {
		expect(wardenHome({ WARDEN_HOME: "/x" })).toBe("/x");
		expect(wardenHome({ HOME: "/home/me" })).toBe("/home/me/.warden");
	});

	test("without HOME: the user's home directory, never a path under the working directory", () => {
		expect(wardenHome({})).toBe(join(homedir(), ".warden"));
	});
});

describe("openStore permissions", () => {
	const mode = (path: string): number => statSync(path).mode & 0o777;

	test("creates the home 0700 and the database files 0600", () => {
		const home = join(dir, "fresh", "home");
		const opened = openStore(join(home, "warden.db"));
		try {
			opened.insertLease({ resource: { kind: "port", port: 8091 }, owner, ttlMs: 1000 }, 5);
			expect(mode(home)).toBe(0o700);
			for (const file of ["warden.db", "warden.db-wal", "warden.db-shm"]) expect(mode(join(home, file))).toBe(0o600);
		} finally {
			opened.close();
		}
	});

	test("tightens a home and a database that group or others could reach", () => {
		const home = join(dir, "loose");
		mkdirSync(home);
		openStore(join(home, "warden.db")).close();
		chmodSync(home, 0o755);
		chmodSync(join(home, "warden.db"), 0o644);
		const opened = openStore(join(home, "warden.db"));
		try {
			expect(mode(home)).toBe(0o700);
			expect(mode(join(home, "warden.db"))).toBe(0o600);
		} finally {
			opened.close();
		}
	});
});

describe("leases", () => {
	test("insert, get, list, delete", () => {
		const lease = store.insertLease({ resource: { kind: "port", port: 8091 }, owner, ttlMs: 1000, label: "x" }, 5);
		expect(lease.acquiredAt).toBe(5);
		expect(lease.heartbeatAt).toBe(5);
		expect(store.getLease(lease.id)).toEqual(lease);
		expect(store.listLeases()).toEqual([lease]);
		expect(store.deleteLeases([lease.id])).toBe(1);
		expect(store.listLeases()).toEqual([]);
	});

	test("same resource cannot be leased twice", () => {
		store.insertLease({ resource: { kind: "port", port: 8091 }, owner, ttlMs: 1000 }, 1);
		expect(() => store.insertLease({ resource: { kind: "port", port: 8091 }, owner, ttlMs: 1000 }, 2)).toThrow();
	});

	test("findLeaseByResource + heartbeat", () => {
		const lease = store.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "U1", name: "n" }, owner, ttlMs: 1000, pid: 7 },
			1
		);
		expect(store.findLeaseByResource({ kind: "device", platform: "ios", id: "U1", name: "other" })?.id).toBe(lease.id);
		expect(store.heartbeat([lease.id], 50)).toBe(1);
		expect(store.getLease(lease.id)?.heartbeatAt).toBe(50);
		expect(store.getLease(lease.id)?.pid).toBe(7);
	});

	test("listLeasesByOwner", () => {
		store.insertLease({ resource: { kind: "port", port: 1 }, owner, ttlMs: 1 }, 1);
		store.insertLease({ resource: { kind: "port", port: 2 }, owner: { kind: "user", pid: 3, cwd: "/" }, ttlMs: 1 }, 1);
		expect(store.listLeasesByOwner(owner).map((l) => l.resource)).toEqual([{ kind: "port", port: 1 }]);
	});

	test("reclaimStale deletes dead leases only", () => {
		const dead = store.insertLease({ resource: { kind: "port", port: 1 }, owner, ttlMs: 10 }, 0);
		const live = store.insertLease({ resource: { kind: "port", port: 2 }, owner, ttlMs: 10_000 }, 0);
		expect(store.reclaimStale(100, () => false)).toEqual([dead.id]);
		expect(store.listLeases().map((l) => l.id)).toEqual([live.id]);
	});

	test("heartbeat with a period marks the leases supervised; a plain heartbeat keeps the period", () => {
		const lease = store.insertLease({ resource: { kind: "port", port: 1 }, owner, ttlMs: 60_000, pid: 7 }, 0);
		expect(store.getLease(lease.id)?.heartbeatMs).toBeUndefined();
		expect(store.heartbeat([lease.id], 10, 30_000)).toBe(1);
		expect(store.getLease(lease.id)).toMatchObject({ heartbeatAt: 10, heartbeatMs: 30_000 });
		expect(store.heartbeat([lease.id], 20)).toBe(1);
		expect(store.getLease(lease.id)).toMatchObject({ heartbeatAt: 20, heartbeatMs: 30_000 });
	});

	test("reclaimStale takes a supervised lease three periods after its pid died, a pid-less one at the TTL", () => {
		const supervised = store.insertLease({ resource: { kind: "port", port: 1 }, owner, ttlMs: 30 * 60_000, pid: 7 }, 0);
		const pidless = store.insertLease({ resource: { kind: "port", port: 2 }, owner, ttlMs: 30 * 60_000 }, 0);
		store.heartbeat([supervised.id, pidless.id], 1_000, 30_000);
		expect(store.reclaimStale(1_000 + 90_000, () => false)).toEqual([]);
		expect(store.reclaimStale(1_000 + 90_001, () => true)).toEqual([]);
		expect(store.reclaimStale(1_000 + 90_001, () => false)).toEqual([supervised.id]);
		expect(store.listLeases().map((l) => l.id)).toEqual([pidless.id]);
	});

	test("transaction rolls back on throw", () => {
		expect(() =>
			store.transaction(() => {
				store.insertLease({ resource: { kind: "port", port: 1 }, owner, ttlMs: 1 }, 1);
				throw new Error("boom");
			})
		).toThrow("boom");
		expect(store.listLeases()).toEqual([]);
	});
});

describe("bootedByOwner + meta", () => {
	test("lease remembers its owner booted the device", () => {
		const lease = store.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "U1", name: "n" }, owner, ttlMs: 1000, bootedByOwner: true },
			1
		);
		expect(store.getLease(lease.id)?.bootedByOwner).toBe(true);
		const plain = store.insertLease({ resource: { kind: "port", port: 1 }, owner, ttlMs: 1 }, 1);
		expect(store.getLease(plain.id)?.bootedByOwner).toBeUndefined();
		store.markBootedByOwner(plain.id);
		expect(store.getLease(plain.id)?.bootedByOwner).toBe(true);
	});

	test("shared: insertLease + markShared round-trip (a `warden dev` lease other own processes may drive)", () => {
		const resource = { kind: "device", platform: "ios", id: "U2", name: "n" } as const;
		const shared = store.insertLease({ resource, owner, ttlMs: 1000, shared: true }, 1);
		expect(store.getLease(shared.id)?.shared).toBe(true);
		const plain = store.insertLease({ resource: { kind: "port", port: 2 }, owner, ttlMs: 1 }, 1);
		expect(store.getLease(plain.id)?.shared).toBeUndefined();
		store.markShared([plain.id]);
		expect(store.getLease(plain.id)?.shared).toBe(true);
	});

	test("meta get/set", () => {
		expect(store.getMeta("last_gc_at")).toBeUndefined();
		store.setMeta("last_gc_at", "5");
		store.setMeta("last_gc_at", "6");
		expect(store.getMeta("last_gc_at")).toBe("6");
		store.deleteMeta("last_gc_at");
		store.deleteMeta("never_set");
		expect(store.getMeta("last_gc_at")).toBeUndefined();
	});
});

describe("devices", () => {
	test("record, list, touch, forget", () => {
		store.recordDevice(
			{ platform: "ios", id: "U1", name: "warden-iphone-17-1", profile: "iphone-17", runtime: "iOS-26-5" },
			10
		);
		expect(store.listDevices("ios")).toEqual([
			{
				platform: "ios",
				id: "U1",
				name: "warden-iphone-17-1",
				profile: "iphone-17",
				runtime: "iOS-26-5",
				createdAt: 10,
				lastUsedAt: 10,
			},
		]);
		store.touchDevice("ios", "U1", 20);
		expect(store.listDevices()[0]?.lastUsedAt).toBe(20);
		expect(store.listDevices("android")).toEqual([]);
		store.forgetDevice("ios", "U1");
		expect(store.listDevices()).toEqual([]);
	});
});

describe("concurrency", () => {
	test("concurrent claim processes never receive the same port", async () => {
		const dbPath = join(dir, "race.db");
		openStore(dbPath).close();
		const script = join(import.meta.dir, "store.race-fixture.ts");
		const procs = Array.from({ length: 6 }, () =>
			Bun.spawn(["bun", script, dbPath], { stdout: "pipe", stderr: "inherit" })
		);
		const ports = await Promise.all(procs.map(async (p) => Number((await new Response(p.stdout).text()).trim())));
		expect(await Promise.all(procs.map((p) => p.exited))).toEqual([0, 0, 0, 0, 0, 0]);
		expect(new Set(ports).size).toBe(6);
	});
});

describe("reclaim versus heartbeat", () => {
	const script = join(import.meta.dir, "heartbeat.race-fixture.ts");
	const holder = (dbPath: string, id: string, args: { periodMs: number; everyMs: number; beats: number }) =>
		Bun.spawn(["bun", script, dbPath, id, `${args.periodMs}`, `${args.everyMs}`, `${args.beats}`], {
			stdout: "pipe",
			stderr: "inherit",
		});
	const beats = async (proc: ReturnType<typeof holder>) =>
		(await new Response(proc.stdout).text()).trim().split("\n").map(Number);

	test("a dead-pid supervised lease is never reclaimed while another process keeps heartbeating it", async () => {
		const dbPath = join(dir, "hb-race.db");
		const local = openStore(dbPath);
		const lease = local.insertLease({ resource: { kind: "port", port: 1 }, owner, ttlMs: 60_000, pid: 7 }, Date.now());
		const proc = holder(dbPath, lease.id, { periodMs: 100, everyMs: 10, beats: 30 });
		const reclaimed: string[] = [];
		let exited = false;
		void proc.exited.then(() => {
			exited = true;
		});
		while (!exited) {
			reclaimed.push(...local.reclaimStale(Date.now(), () => false));
			await Bun.sleep(5);
		}
		expect(await proc.exited).toBe(0);
		expect(reclaimed).toEqual([]);
		expect(new Set(await beats(proc))).toEqual(new Set([1]));
		const last = local.getLease(lease.id);
		expect(last?.heartbeatMs).toBe(100);
		const at = last?.heartbeatAt ?? 0;
		expect(local.reclaimStale(at + 300, () => false)).toEqual([]);
		expect(local.reclaimStale(at + 301, () => false)).toEqual([lease.id]);
		local.close();
	});

	test("once reclaimed, the holder's next heartbeat updates nothing and does not bring the lease back", async () => {
		const dbPath = join(dir, "hb-lost.db");
		const local = openStore(dbPath);
		const lease = local.insertLease({ resource: { kind: "port", port: 1 }, owner, ttlMs: 60_000, pid: 7 }, Date.now());
		const proc = holder(dbPath, lease.id, { periodMs: 100, everyMs: 10, beats: 2_000 });
		while (local.getLease(lease.id)?.heartbeatMs === undefined) await Bun.sleep(5);
		expect(local.reclaimStale(Date.now() + 60_001, () => false)).toEqual([lease.id]);
		expect(await proc.exited).toBe(0);
		const counts = await beats(proc);
		expect(counts.at(-1)).toBe(0);
		expect(counts.slice(0, -1).every((n) => n === 1)).toBe(true);
		expect(local.getLease(lease.id)).toBeUndefined();
		local.close();
	});
});

describe("device quarantine + slim state", () => {
	const dev = { platform: "ios", id: "U1", name: "warden-iphone-17-1", profile: "iphone-17" } as const;

	test("quarantine records reason + time, survives recordDevice, unquarantine clears", () => {
		store.recordDevice(dev, 1);
		store.quarantineDevice(dev, "dictation loop", 5);
		expect(store.listDevices()[0]).toMatchObject({ id: "U1", quarantinedAt: 5, quarantineReason: "dictation loop" });
		store.recordDevice(dev, 9);
		expect(store.listDevices()[0]?.quarantinedAt).toBe(5);
		expect(store.unquarantineDevice("U1", 6)).toBe(1);
		expect(store.listDevices()[0]?.quarantinedAt).toBeUndefined();
		expect(store.unquarantineDevice("U1", 6)).toBe(0);
	});

	test("quarantine inserts a device only known by name", () => {
		store.quarantineDevice(dev, undefined, 5);
		expect(store.listDevices()).toHaveLength(1);
		expect(store.listDevices()[0]?.quarantineReason).toBeUndefined();
	});

	test("setSlimmed sets and clears", () => {
		store.recordDevice(dev, 1);
		store.setSlimmed("ios", "U1", 7);
		expect(store.listDevices()[0]?.slimmedAt).toBe(7);
		store.setSlimmed("ios", "U1", undefined);
		expect(store.listDevices()[0]?.slimmedAt).toBeUndefined();
	});

	test("markPersistent stamps a recorded device, keeps its profile, survives recordDevice", () => {
		store.recordDevice(dev, 1);
		store.markPersistent("ios", "U1", 7);
		store.recordDevice(dev, 9);
		expect(store.listDevices()[0]).toMatchObject({ persistentAt: 7, profile: "iphone-17" });
	});

	test("markPersistent never records a device only known by name (that would make it warden-created)", () => {
		store.markPersistent("ios", "U1", 7);
		expect(store.listDevices()).toEqual([]);
	});

	test("migrates a database created before the columns existed", () => {
		const old = join(dir, "old.db");
		const db = new Database(old, { create: true });
		for (const sql of MIGRATIONS.slice(0, 3)) db.exec(sql);
		db.exec("PRAGMA user_version = 3");
		db.exec("INSERT INTO devices VALUES ('ios', 'U9', 'warden-iphone-17-9', 'iphone-17', NULL, 1, 1)");
		db.close();
		const migrated = openStore(old);
		expect(migrated.listDevices()[0]).toMatchObject({ id: "U9" });
		migrated.quarantineDevice(dev, "x", 2);
		expect(migrated.listDevices().find((d) => d.id === "U1")?.quarantinedAt).toBe(2);
		migrated.close();
	});
});

describe("lease heartbeat period migration", () => {
	test("a database from before heartbeat_ms upgrades; old leases keep a NULL period (TTL rule)", () => {
		const old = join(dir, "old-leases.db");
		const db = new Database(old, { create: true });
		for (const sql of MIGRATIONS.slice(0, 4)) db.exec(sql);
		db.exec("PRAGMA user_version = 4");
		db.exec(
			`INSERT INTO leases (id, resource_key, resource, owner_key, owner, label, acquired_at, heartbeat_at, ttl_ms, pid)
			 VALUES ('l_old', 'port:1', '{"kind":"port","port":1}', 'agent:s1', '{"kind":"agent","sessionId":"s1","cwd":"/tmp"}', NULL, 0, 0, 60000, 7)`
		);
		db.close();
		const migrated = openStore(old);
		const column = migrated.db
			.query<{ name: string; notnull: number }, []>("PRAGMA table_info(leases)")
			.all()
			.find((c) => c.name === "heartbeat_ms");
		expect(column).toEqual(expect.objectContaining({ name: "heartbeat_ms", notnull: 0 }));
		expect(migrated.getLease("l_old")).toMatchObject({ id: "l_old", pid: 7 });
		expect(migrated.getLease("l_old")?.heartbeatMs).toBeUndefined();
		expect(migrated.reclaimStale(59_000, () => false)).toEqual([]);
		migrated.close();
	});
});

describe("build kinds migration", () => {
	test("a database from before kinds keeps its builds as legacy, with empty kind columns", () => {
		const old = join(dir, "old-builds.db");
		const db = new Database(old, { create: true });
		const beforeKinds = MIGRATIONS.findIndex((sql) => sql.includes("ADD COLUMN kind"));
		for (const sql of MIGRATIONS.slice(0, beforeKinds)) db.exec(sql);
		db.exec(`PRAGMA user_version = ${beforeKinds}`);
		db.exec("INSERT INTO builds VALUES ('k', 'ios', 'p', 'H', '/c/H/A.app', 'build', 5, 1, 2)");
		db.close();
		const migrated = openStore(old);
		const columns = migrated.db
			.query<{ name: string }, []>("PRAGMA table_info(builds)")
			.all()
			.map((c) => c.name);
		expect(columns).toEqual([
			"project_key",
			"platform",
			"profile",
			"hash",
			"path",
			"source",
			"size",
			"created_at",
			"last_used_at",
			"kind",
			"base_hash",
			"js_key",
			"worktree",
			"branch",
		]);
		expect(migrated.db.query("SELECT kind, base_hash, js_key, worktree, branch FROM builds").get()).toEqual({
			kind: "legacy",
			base_hash: null,
			js_key: null,
			worktree: null,
			branch: null,
		});
		expect(listBuilds(migrated)).toEqual([
			{
				projectKey: "k",
				platform: "ios",
				profile: "p",
				hash: "H",
				path: "/c/H/A.app",
				source: "build",
				size: 5,
				createdAt: 1,
				lastUsedAt: 2,
			},
		]);
		migrated.close();
	});
});

describe("fingerprints memo migration (17-5)", () => {
	test("a database from before the fingerprints table upgrades and gets an empty one", () => {
		const old = join(dir, "old-fp.db");
		const db = new Database(old, { create: true });
		for (const sql of MIGRATIONS.slice(0, 5)) db.exec(sql);
		db.exec("PRAGMA user_version = 5");
		db.close();
		const migrated = openStore(old);
		const columns = migrated.db
			.query<{ name: string }, []>("PRAGMA table_info(fingerprints)")
			.all()
			.map((c) => c.name);
		expect(columns).toEqual(["root", "platform", "variant", "command", "signature", "native", "computed_at"]);
		migrated.close();
	});
});

describe("installs identity migration (17-7)", () => {
	test("an install recorded before the container columns existed reads back without them", () => {
		const old = join(dir, "old-installs.db");
		const db = new Database(old, { create: true });
		for (const sql of MIGRATIONS.slice(0, 6)) db.exec(sql);
		db.exec("PRAGMA user_version = 6");
		db.exec("INSERT INTO installs VALUES ('ios', 'U1', 'com.x', 'H', 1)");
		db.close();
		const migrated = openStore(old);
		expect(getInstall(migrated, "ios", "U1", "com.x")).toEqual({
			platform: "ios",
			deviceId: "U1",
			bundleId: "com.x",
			hash: "H",
			installedAt: 1,
		});
		recordInstall(migrated, {
			platform: "ios",
			deviceId: "U1",
			bundleId: "com.x",
			hash: "H2",
			installedAt: 2,
			container: "/c/App.app",
			exeStamp: "1:2",
		});
		expect(getInstall(migrated, "ios", "U1", "com.x")).toMatchObject({ container: "/c/App.app", exeStamp: "1:2" });
		recordInstall(migrated, { platform: "ios", deviceId: "U1", bundleId: "com.x", hash: "H3", installedAt: 3 });
		expect(getInstall(migrated, "ios", "U1", "com.x")?.container).toBeUndefined();
		migrated.close();
	});
});

describe("pragmas", () => {
	test("WAL with synchronous NORMAL: a commit does not fsync, a crash cannot corrupt", () => {
		expect(store.db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
		expect(store.db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous).toBe(1);
		expect(store.db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(15000);
	});
});

describe("gcWork", () => {
	const IDLE = 20 * 60_000;
	const NOW = 100 * 60_000;
	const dead = () => false;
	const device = (id: string) => ({ platform: "ios" as const, id, name: `warden-iphone-17-${id}` });
	const lease = (id: string) => ({
		kind: "device" as const,
		platform: "ios" as const,
		id,
		name: `warden-iphone-17-${id}`,
	});

	test("nothing stale and nothing idle: no work", () => {
		store.insertLease({ resource: lease("U1"), owner, ttlMs: 60_000 }, NOW);
		store.recordDevice(device("U1"), NOW - 60_000);
		store.recordDevice(device("U2"), NOW - 5 * 60_000);
		expect(store.gcWork(NOW, IDLE, dead)).toEqual({ staleLeases: 0, idleDevices: 0 });
	});

	test("an empty store has no work", () => {
		expect(store.gcWork(NOW, IDLE, dead)).toEqual({ staleLeases: 0, idleDevices: 0 });
	});

	test("a lease whose heartbeat expired and whose pid is gone is stale; a live pid keeps it", () => {
		store.insertLease({ resource: lease("U1"), owner, ttlMs: 1_000, pid: 4242 }, 0);
		store.insertLease({ resource: { kind: "port", port: 9 }, owner, ttlMs: 1_000 }, 0);
		expect(store.gcWork(NOW, IDLE, dead).staleLeases).toBe(2);
		expect(store.gcWork(NOW, IDLE, (pid) => pid === 4242).staleLeases).toBe(1);
	});

	test("an unleased device idle for the window is work; a leased or recently used one is not", () => {
		store.recordDevice(device("U1"), NOW - IDLE);
		store.recordDevice(device("U2"), NOW - IDLE - 1);
		store.recordDevice(device("U3"), NOW - IDLE + 1);
		store.insertLease({ resource: lease("U2"), owner, ttlMs: 60_000 }, NOW);
		expect(store.gcWork(NOW, IDLE, dead).idleDevices).toBe(1);
	});

	test("a device that was already idle when the last gc ran is not work again until it is used", () => {
		store.recordDevice(device("U1"), 10 * 60_000);
		store.recordDevice(device("U2"), 70 * 60_000);
		expect(store.gcWork(NOW, IDLE, dead).idleDevices).toBe(2);
		store.setMeta("last_gc_at", String(60 * 60_000));
		expect(store.gcWork(NOW, IDLE, dead).idleDevices).toBe(1);
		store.setMeta("last_gc_at", String(NOW));
		expect(store.gcWork(NOW, IDLE, dead).idleDevices).toBe(0);
		store.touchDevice("ios", "U1", 105 * 60_000);
		expect(store.gcWork(105 * 60_000 + IDLE, IDLE, dead).idleDevices).toBe(1);
		expect(store.gcWork(105 * 60_000 + IDLE - 1, IDLE, dead).idleDevices).toBe(0);
	});

	test("devices of every platform count; the lease must be on that platform's device", () => {
		store.recordDevice({ platform: "android", id: "emulator-5554", name: "warden-pixel-10-1" }, 0);
		store.recordDevice({ platform: "ios", id: "emulator-5554", name: "warden-iphone-17-x" }, 0);
		store.insertLease(
			{
				resource: { kind: "device", platform: "android", id: "emulator-5554", name: "warden-pixel-10-1" },
				owner,
				ttlMs: 60_000,
			},
			NOW
		);
		expect(store.gcWork(NOW, IDLE, dead).idleDevices).toBe(1);
	});
});

describe("boot queue", () => {
	const newEntry = (id: string, now: number, over: Partial<QueueEntry> = {}): QueueEntry => ({
		id,
		platform: "ios",
		profile: "iphone-17",
		units: 1,
		priority: 10,
		enqueuedAt: now,
		heartbeatAt: now,
		owner,
		...over,
	});

	test("enqueue, list, refresh, dequeue round-trip", () => {
		const full = newEntry("q1", 5, { label: "x", pid: 7 });
		expect(store.enqueue(full)).toEqual(full);
		store.enqueue(newEntry("q2", 6));
		expect(store.listQueue()).toEqual([full, newEntry("q2", 6)]);
		expect(store.refreshQueue("q1", 50)).toBe(true);
		expect(store.listQueue()[0]?.heartbeatAt).toBe(50);
		expect(store.dequeue("q1")).toBe(true);
		expect(store.dequeue("q1")).toBe(false);
		expect(store.refreshQueue("q1", 60)).toBe(false);
		expect(store.listQueue().map((e) => e.id)).toEqual(["q2"]);
	});

	test("the wait reason round-trips, a refresh rewrites it and a bare refresh keeps it", () => {
		store.enqueue(newEntry("q1", 5, { reason: "behind-earlier" }));
		expect(store.listQueue()[0]?.reason).toBe("behind-earlier");
		store.refreshQueue("q1", 10, "ram-budget");
		expect(store.listQueue()[0]?.reason).toBe("ram-budget");
		store.refreshQueue("q1", 20);
		expect(store.listQueue()[0]).toMatchObject({ reason: "ram-budget", heartbeatAt: 20 });
		store.enqueue(newEntry("q1", 30));
		expect(store.listQueue()[0]?.reason).toBeUndefined();
	});

	test("a queue row written before the reason column reads back without one", () => {
		const old = join(dir, "old-queue.db");
		const db = new Database(old, { create: true });
		for (const sql of MIGRATIONS.slice(0, MIGRATIONS.length - 1)) db.exec(sql);
		db.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
		db.exec(
			`INSERT INTO boot_queue (id, platform, profile, units, priority, enqueued_at, heartbeat_at, owner_key, owner)
			 VALUES ('q_old', 'ios', 'iphone-17', 1, 10, 0, 0, 'agent:s1', '{"kind":"agent","sessionId":"s1","cwd":"/tmp"}')`
		);
		db.close();
		const migrated = openStore(old);
		expect(migrated.listQueue()).toHaveLength(1);
		expect(migrated.listQueue()[0]?.reason).toBeUndefined();
		migrated.close();
	});

	test("re-enqueue of the same id keeps enqueuedAt and priority", () => {
		store.enqueue(newEntry("q1", 5));
		const again = store.enqueue(newEntry("q1", 99, { units: 3, priority: 0 }));
		expect(again.enqueuedAt).toBe(5);
		expect(again.units).toBe(3);
	});

	test("reclaimStaleQueue drops dead pids and stale heartbeats, keeps live ones", () => {
		store.enqueue(newEntry("dead", 0, { pid: 1 }));
		store.enqueue(newEntry("live", 0, { pid: 2 }));
		store.enqueue(newEntry("nopid-fresh", 0));
		const now = 1000;
		expect(store.reclaimStaleQueue(now, (pid) => pid === 2)).toEqual(["dead"]);
		expect(store.listQueue().map((e) => e.id)).toEqual(["live", "nopid-fresh"]);
		expect(store.reclaimStaleQueue(QUEUE_TTL_MS, () => true)).toEqual([]);
		expect(store.reclaimStaleQueue(QUEUE_TTL_MS + 1, () => true).sort()).toEqual(["live", "nopid-fresh"]);
	});

	test("migration adds boot_queue to an existing db", () => {
		const old = join(dir, "old-queue.db");
		const db = new Database(old, { create: true });
		for (const sql of MIGRATIONS.slice(0, -1)) db.exec(sql);
		db.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
		db.close();
		const migrated = openStore(old);
		expect(migrated.listQueue()).toEqual([]);
		migrated.enqueue(newEntry("q1", 1));
		expect(migrated.listQueue()).toHaveLength(1);
		migrated.close();
	});

	test("migration adds orphan_conditions and its trigger to a database that has lease_conditions", () => {
		const old = join(dir, "old-orphans.db");
		const db = new Database(old, { create: true });
		for (const sql of MIGRATIONS.slice(0, -1)) db.exec(sql);
		db.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
		db.close();
		const migrated = openStore(old);
		const lease = migrated.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "U1", name: "n" },
				owner: { kind: "user", pid: 1, cwd: "/" },
				ttlMs: 1,
			},
			1
		);
		migrated.db
			.query("INSERT INTO lease_conditions (lease_id, area, json, owned, set_at) VALUES (?, 'battery', '{}', '[]', 1)")
			.run(lease.id);
		migrated.deleteLeases([lease.id]);
		expect(migrated.db.query("SELECT lease_id, area FROM orphan_conditions").all()).toEqual([
			{ lease_id: lease.id, area: "battery" },
		]);
		migrated.close();
	});

	test("concurrent enqueues from many processes all land", async () => {
		const dbPath = join(dir, "queue-race.db");
		openStore(dbPath).close();
		const script = join(import.meta.dir, "queue.race-fixture.ts");
		const procs = Array.from({ length: 6 }, (_, i) =>
			Bun.spawn(["bun", script, dbPath, `r${i}`], { stdout: "pipe", stderr: "inherit" })
		);
		expect(await Promise.all(procs.map((p) => p.exited))).toEqual([0, 0, 0, 0, 0, 0]);
		const local = openStore(dbPath);
		expect(
			local
				.listQueue()
				.map((e) => e.id)
				.sort()
		).toEqual(["r0", "r1", "r2", "r3", "r4", "r5"]);
		local.close();
	});
});

describe("host owner key migration", () => {
	type Row = { owner_key: string; owner: string };
	const hostRow = (machineId: string, user: string) => JSON.stringify({ kind: "host", machineId, user });

	function oldStore(): string {
		const path = join(dir, "old-host-owners.db");
		const db = new Database(path, { create: true });
		const before = MIGRATIONS.findIndex((sql) => sql.includes(HOST_OWNER_KEY_MIGRATION));
		expect(before).toBeGreaterThan(0);
		for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
		db.exec(`PRAGMA user_version = ${before}`);
		const lease = db.query(
			`INSERT INTO leases (id, resource_key, resource, owner_key, owner, acquired_at, heartbeat_at, ttl_ms, claim_id)
			 VALUES (?, ?, ?, ?, ?, 0, 0, 90000, ?)`
		);
		lease.run("l_a", "port:1", '{"kind":"port","port":1}', "host:m1", hostRow("m1", "alice"), "c_a");
		lease.run("l_b", "port:2", '{"kind":"port","port":2}', "host:m1", hostRow("m1", "bob"), "c_b");
		lease.run("l_odd", "port:3", '{"kind":"port","port":3}', 'host:m"\\é/x', hostRow('m"\\é/x', "u:1"), null);
		lease.run(
			"l_agent",
			"port:4",
			'{"kind":"port","port":4}',
			"agent:s1",
			'{"kind":"agent","sessionId":"s1","cwd":"/tmp"}',
			"c_x"
		);
		db.query(
			`INSERT INTO boot_queue (id, platform, profile, units, priority, enqueued_at, heartbeat_at, owner_key, owner, claim_id)
			 VALUES ('q_c', 'ios', 'iphone-17', 1, 10, 0, 0, 'host:m2', ?, 'c_q')`
		).run(hostRow("m2", "carol"));
		const key = db.query(
			"INSERT INTO claim_keys (owner_key, key, claim_id, platform, profile, count, created_at) VALUES (?, ?, ?, 'ios', 'p', 1, 0)"
		);
		key.run("host:m1", "k1", "c_a");
		key.run("host:m1", "k2", "c_b");
		key.run("host:m2", "k3", "c_q");
		key.run("host:m9", "k4", "c_gone");
		key.run("agent:s1", "k5", "c_x");
		const event = db.query("INSERT INTO lease_events (at, type, lease_id, owner_key) VALUES (0, 'granted', ?, ?)");
		event.run("l_a", "host:m1");
		event.run("l_gone", "host:m1");
		db.close();
		return path;
	}

	test("every live row is re-keyed from the owner it stores, so two users on one machine id split", () => {
		const migrated = openStore(oldStore());
		const alice: Owner = { kind: "host", machineId: "m1", user: "alice" };
		const bob: Owner = { kind: "host", machineId: "m1", user: "bob" };
		expect(migrated.listLeasesByOwner(alice).map((l) => l.id)).toEqual(["l_a"]);
		expect(migrated.listLeasesByOwner(bob).map((l) => l.id)).toEqual(["l_b"]);
		for (const table of ["leases", "boot_queue"]) {
			for (const row of migrated.db.query<Row, []>(`SELECT owner_key, owner FROM ${table}`).all()) {
				expect(row.owner_key).toBe(ownerKey(JSON.parse(row.owner) as Owner));
			}
		}
		expect(migrated.listLeasesByOwner({ kind: "agent", sessionId: "s1", cwd: "/" }).map((l) => l.id)).toEqual([
			"l_agent",
		]);
		migrated.close();
	});

	test("old rows keep working for their original owner and nobody else", () => {
		const migrated = openStore(oldStore());
		const lease = migrated.getLease("l_a");
		expect(lease).toBeDefined();
		if (lease === undefined) return;
		expect(sameOwner(lease.owner, { kind: "host", machineId: "m1", user: "alice" })).toBe(true);
		expect(sameOwner(lease.owner, { kind: "host", machineId: "m1", user: "bob" })).toBe(false);
		expect(sameOwner(lease.owner, { kind: "host", machineId: "m1", user: "alice", org: "o1" })).toBe(false);
		expect(migrated.listLeasesByOwner({ kind: "host", machineId: "m1", user: "alice", org: "o1" })).toEqual([]);
		migrated.close();
	});

	test("idempotency keys follow their claim; a key whose claim is gone is dropped; other owners untouched", () => {
		const migrated = openStore(oldStore());
		const key = (owner: Owner, k: string) => migrated.getClaimKey(ownerKey(owner), k)?.claimId;
		expect(key({ kind: "host", machineId: "m1", user: "alice" }, "k1")).toBe("c_a");
		expect(key({ kind: "host", machineId: "m1", user: "bob" }, "k2")).toBe("c_b");
		expect(key({ kind: "host", machineId: "m2", user: "carol" }, "k3")).toBe("c_q");
		expect(migrated.getClaimKey("host:m1", "k1")).toBeUndefined();
		expect(migrated.getClaimKey("host:m9", "k4")).toBeUndefined();
		expect(migrated.getClaimKey("agent:s1", "k5")?.claimId).toBe("c_x");
		const events = migrated.db
			.query<{ lease_id: string; owner_key: string }, []>("SELECT lease_id, owner_key FROM lease_events ORDER BY id")
			.all();
		expect(events).toEqual([
			{ lease_id: "l_a", owner_key: ownerKey({ kind: "host", machineId: "m1", user: "alice" }) },
			{ lease_id: "l_gone", owner_key: "host:m1" },
		]);
		migrated.close();
	});
});

describe("ownerKey and ownerTag", () => {
	const owners: Owner[] = [
		{ kind: "host", machineId: "m1", user: "alice" },
		{ kind: "host", machineId: "m1", user: "bob" },
		{ kind: "host", machineId: "m1", user: "alice", org: "o1" },
		{ kind: "host", machineId: "m1", user: "alice", org: "o2" },
		{ kind: "host", machineId: "m1:alice", user: "x" },
		{ kind: "host", machineId: "m1", user: "alice:x" },
		{ kind: "host", machineId: "m2", user: "alice" },
		{ kind: "agent", sessionId: "m1", cwd: "/" },
		{ kind: "ci", runId: "m1" },
		{ kind: "user", pid: 7, cwd: "/" },
	];
	test("two owners share a key exactly when sameOwner says they are the same", () => {
		for (const a of owners) {
			for (const b of owners) expect(ownerKey(a) === ownerKey(b)).toBe(sameOwner(a, b));
		}
	});
	test("ownerTag is short, stable, distinct per owner and carries no raw id", () => {
		const tags = owners.map((owner) => ownerTag(owner, "salt"));
		expect(new Set(tags).size).toBe(owners.length);
		expect(ownerTag({ kind: "host", machineId: "m1", user: "alice" }, "salt")).toBe(tags[0] ?? "");
		for (const tag of tags) {
			expect(tag).toMatch(/^[0-9a-f]{12}$/);
			expect(tag).not.toContain("alice");
		}
	});
});

describe("leases and reboots", () => {
	const BOOT_A = "bootsession:aaaaaaaa-0000-0000-0000-000000000000";
	const BOOT_B = "bootsession:bbbbbbbb-0000-0000-0000-000000000000";
	const dead = () => false;
	const port = (n: number) => ({ resource: { kind: "port", port: n } as const, owner, ttlMs: 60_000 });
	/** the same database as a process of boot `id` sees it */
	const inBoot = (id: string | undefined) => new Store(store.db, () => id);

	test("a lease from another boot is dead at once, whatever its heartbeat and pid say", () => {
		const lease = inBoot(BOOT_A).insertLease({ ...port(1), pid: 42 }, 1_000);
		expect(isLeaseAlive(lease, 1_000, dead)).toBe(true);
		const after = inBoot(BOOT_B);
		const [seen] = after.listLeases();
		expect(seen?.endedByReboot).toBe(true);
		expect(seen && isLeaseAlive(seen, 1_000, () => true)).toBe(false);
		expect(after.gcWork(1_000, 60_000, () => true).staleLeases).toBe(1);
		expect(after.reclaimStale(1_000, () => true)).toEqual([lease.id]);
		expect(after.listLeases()).toEqual([]);
	});

	test("the same boot keeps today's rules, even for a lease stamped seconds before the corrected boot time", () => {
		const boot = inBoot(BOOT_A);
		// the clock ran 8 s behind when the lease was taken, then was corrected
		const lease = boot.insertLease(port(1), 992_000);
		const [seen] = boot.listLeases();
		expect(seen).toEqual(lease);
		expect(seen && "endedByReboot" in seen).toBe(false);
		expect(boot.reclaimStale(1_000_000, dead)).toEqual([]);
		expect(boot.reclaimStale(992_000 + 60_001, dead)).toEqual([lease.id]);
	});

	test("on boot times alone, a clock corrected by 8 s keeps the lease alive", () => {
		inBoot("boottime:1000000").insertLease(port(1), 1_000_500);
		expect(inBoot("boottime:1008000").reclaimStale(1_008_500, dead)).toEqual([]);
		expect(inBoot("boottime:1500000").reclaimStale(1_008_500, dead)).toHaveLength(1);
	});

	test("no boot identity on the lease (an older warden's), or none readable now: today's rules", () => {
		const old = inBoot(undefined).insertLease(port(1), 1_000);
		const stamped = inBoot(BOOT_A).insertLease(port(2), 1_000);
		expect(inBoot(BOOT_B).getLease(old.id)?.endedByReboot).toBeUndefined();
		expect(inBoot(undefined).getLease(stamped.id)?.endedByReboot).toBeUndefined();
		expect(inBoot(BOOT_B).reclaimStale(61_000, dead)).toEqual([stamped.id]);
		expect(inBoot(BOOT_B).reclaimStale(61_001, dead)).toEqual([old.id]);
	});

	test("a heartbeat never brings a lease back from an earlier boot; it stamps one that has no identity", () => {
		const ended = inBoot(BOOT_A).insertLease(port(1), 1_000);
		const old = inBoot(undefined).insertLease(port(2), 1_000);
		expect(inBoot(BOOT_B).heartbeat([ended.id, old.id], 5_000)).toBe(1);
		expect(inBoot(BOOT_B).getLease(ended.id)).toMatchObject({ heartbeatAt: 1_000, endedByReboot: true });
		expect(inBoot(BOOT_B).getLease(old.id)?.endedByReboot).toBeUndefined();
		// renewed in boot B, so it ends with boot B
		expect(inBoot(BOOT_A).getLease(old.id)?.endedByReboot).toBe(true);
	});

	test("a heartbeat with no readable identity keeps the recorded one", () => {
		const lease = inBoot(BOOT_A).insertLease(port(1), 1_000);
		expect(inBoot(undefined).heartbeat([lease.id], 2_000)).toBe(1);
		expect(inBoot(BOOT_B).getLease(lease.id)?.endedByReboot).toBe(true);
	});

	test("reclaimEarlierBoots drops only earlier boots' leases, not expired ones of this boot", () => {
		const earlier = inBoot(BOOT_A).insertLease(port(1), 1_000);
		const expired = inBoot(BOOT_B).insertLease({ ...port(2), ttlMs: 1 }, 0);
		const old = inBoot(undefined).insertLease({ ...port(3), ttlMs: 1 }, 0);
		expect(inBoot(BOOT_B).reclaimEarlierBoots(1_000)).toEqual([earlier.id]);
		const kept = inBoot(BOOT_B).listLeases();
		expect(kept.map((l) => l.id).sort()).toEqual([expired.id, old.id].sort());
	});

	test("a lease on another machine's device outlives this one's restart, on the TTL and pid rules alone", () => {
		const elsewhere: Resource[] = [
			{ kind: "host-device", host: "mac", remoteLeaseId: "R1", platform: "ios", id: "U1", name: "warden-iphone-1" },
			{ kind: "remote-device", platform: "ios", id: "rd1", name: "iphone-17" },
		];
		const ids = elsewhere.map((resource) => inBoot(BOOT_A).insertLease({ resource, owner, ttlMs: 60_000 }, 1_000).id);
		const local: Resource[] = [
			{ kind: "device", platform: "ios", id: "U2", name: "warden-iphone-2" },
			{ kind: "port", port: 1 },
			{ kind: "build", key: "k1" },
		];
		const ended = local.map((resource) => inBoot(BOOT_A).insertLease({ resource, owner, ttlMs: 60_000 }, 1_000).id);
		const after = inBoot(BOOT_B);
		for (const id of ids) expect(after.getLease(id)?.endedByReboot).toBeUndefined();
		for (const id of ended) expect(after.getLease(id)?.endedByReboot).toBe(true);
		expect(after.reclaimEarlierBoots(1_000).sort()).toEqual([...ended].sort());
		expect(after.reclaimStale(61_000, dead)).toEqual([]);
		expect(after.heartbeat(ids, 50_000)).toBe(2);
		expect(after.reclaimStale(110_000, dead)).toEqual([]);
		expect(after.reclaimStale(110_001, dead).sort()).toEqual([...ids].sort());
	});

	test("a pid recorded in an earlier boot does not keep a lease elsewhere alive, even once renewed", () => {
		const resource: Resource = {
			kind: "host-device",
			host: "mac",
			remoteLeaseId: "R1",
			platform: "ios",
			id: "U1",
			name: "warden-iphone-1",
		};
		const { id } = inBoot(BOOT_A).insertLease({ resource, owner, ttlMs: 60_000, pid: 42 }, 1_000);
		expect(inBoot(BOOT_A).getLease(id)?.pidFromEarlierBoot).toBeUndefined();
		const after = inBoot(BOOT_B);
		expect(after.getLease(id)?.pidFromEarlierBoot).toBe(true);
		expect(after.reclaimStale(61_000, () => true)).toEqual([]);
		expect(after.heartbeat([id], 50_000)).toBe(1);
		expect(after.getLease(id)?.pidFromEarlierBoot).toBe(true);
		expect(after.reclaimStale(110_000, () => true)).toEqual([]);
		expect(after.reclaimStale(110_001, () => true)).toEqual([id]);
	});

	test("a database from before boot_id upgrades: its leases still read, with no boot identity", () => {
		const old = join(dir, "old-boot.db");
		const db = new Database(old, { create: true });
		const before = MIGRATIONS.findIndex((sql) => sql.includes("ADD COLUMN boot_id"));
		expect(before).toBeGreaterThan(0);
		for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
		db.exec(`PRAGMA user_version = ${before}`);
		db.exec(OLD_INSERT);
		db.close();
		const migrated = openStore(old);
		expect(migrated.getLease("l_old")).toEqual({
			id: "l_old",
			resource: { kind: "port", port: 1 },
			owner,
			acquiredAt: 0,
			heartbeatAt: 0,
			ttlMs: 60_000,
			pid: 7,
		});
		expect(migrated.reclaimStale(59_000, dead)).toEqual([]);
		migrated.close();
	});

	test("an older warden's statements still work on the new schema", () => {
		store.db.exec(OLD_INSERT);
		store.db.exec("UPDATE leases SET heartbeat_at = 5, heartbeat_ms = COALESCE(NULL, heartbeat_ms) WHERE id = 'l_old'");
		expect(store.getLease("l_old")).toMatchObject({ id: "l_old", heartbeatAt: 5 });
		expect(store.getLease("l_old")?.endedByReboot).toBeUndefined();
	});
});

describe("far releases", () => {
	const dead = () => false;
	const ON_HOST: FarResource = {
		kind: "host-device",
		host: "mac",
		remoteLeaseId: "R1",
		platform: "ios",
		id: "U1",
		name: "warden-iphone-1",
	};
	const HOSTED: FarResource = {
		kind: "remote-device",
		platform: "ios",
		id: "rd1",
		name: "iphone-17",
		account: "work",
		organizationId: "o1",
	};
	const owed = (resource: FarResource, shutdown = true) => ({ resource, shutdown });
	const lease = (resource: Resource, at = 0) => store.insertLease({ resource, owner, ttlMs: 1_000 }, at);

	test("reclaiming an expired lease on a device elsewhere records its release; a live one and local ones do not", () => {
		lease(ON_HOST);
		lease({ kind: "port", port: 1 });
		lease({ kind: "device", platform: "ios", id: "L1", name: "local" });
		lease(HOSTED, 5_000);
		expect(store.reclaimStale(5_000, dead)).toHaveLength(3);
		expect(store.farReleasesDue(5_000)).toBe(1);
		expect(store.takeFarReleases(5_000)).toEqual({ due: [owed(ON_HOST)], gaveUp: [] });
	});

	test("the account and organization a hosted device was claimed under are kept", () => {
		lease(HOSTED);
		store.reclaimStale(5_000, dead);
		expect(store.takeFarReleases(5_000).due).toEqual([owed(HOSTED)]);
	});

	test("a lease that was released, or rolled back, records nothing", () => {
		store.deleteLeases([lease(ON_HOST).id], { type: "released", now: 1 });
		store.deleteLeases([lease(HOSTED).id]);
		expect(store.farReleasesDue(1)).toBe(0);
	});

	test("a taken release is not handed out again before its backoff, nor ever once it is settled", () => {
		lease(ON_HOST);
		store.reclaimStale(5_000, dead);
		expect(store.takeFarReleases(5_000).due).toHaveLength(1);
		store.unsentFarReleases([ON_HOST]);
		expect(store.farReleasesDue(5_000)).toBe(0);
		expect(store.takeFarReleases(5_000 + FAR_RELEASE_BACKOFF_MS - 1).due).toEqual([]);
		expect(store.takeFarReleases(5_000 + FAR_RELEASE_BACKOFF_MS).due).toEqual([owed(ON_HOST)]);
		store.settleFarReleases([ON_HOST]);
		expect(store.takeFarReleases(FAR_RELEASE_GIVE_UP_MS * 2)).toEqual({ due: [], gaveUp: [] });
	});

	test("given up after the bound, once; one never tried still gets its try, however late", () => {
		lease(ON_HOST);
		store.reclaimStale(5_000, dead);
		const late = 5_000 + FAR_RELEASE_GIVE_UP_MS;
		expect(store.takeFarReleases(late)).toEqual({ due: [owed(ON_HOST)], gaveUp: [] });
		const later = late + FAR_RELEASE_GIVE_UP_MS;
		expect(store.takeFarReleases(later)).toEqual({ due: [], gaveUp: [ON_HOST] });
		expect(store.takeFarReleases(later * 2)).toEqual({ due: [], gaveUp: [] });
	});

	test("one a local lease holds again is dropped, not sent", () => {
		lease(ON_HOST);
		store.reclaimStale(5_000, dead);
		const again = lease(ON_HOST, 5_000);
		expect(store.takeFarReleases(5_000)).toEqual({ due: [], gaveUp: [] });
		expect(store.farReleasesDue(FAR_RELEASE_GIVE_UP_MS)).toBe(0);
		expect(store.getLease(again.id)).toBeDefined();
	});

	test("one owed by a release being sent now waits for its backoff, and keeps the caller's --no-shutdown", () => {
		const held = lease(ON_HOST);
		store.oweFarReleases([ON_HOST], 5_000, { shutdown: false });
		store.deleteLeases([held.id], { type: "released", now: 5_000 });
		expect(store.farReleasesDue(5_000)).toBe(0);
		store.unsentFarReleases([ON_HOST]);
		expect(store.takeFarReleases(5_000 + FAR_RELEASE_BACKOFF_MS)).toEqual({ due: [owed(ON_HOST, false)], gaveUp: [] });
	});

	test("owed while the lease being released is still recorded here: not sent, and not forgotten either", () => {
		const held = lease(ON_HOST);
		store.oweFarReleases([ON_HOST], 5_000, { shutdown: true });
		store.unsentFarReleases([ON_HOST]);
		const next = 5_000 + FAR_RELEASE_BACKOFF_MS;
		expect(store.farReleasesDue(next)).toBe(0);
		expect(store.takeFarReleases(next)).toEqual({ due: [], gaveUp: [] });
		store.deleteLeases([held.id]);
		expect(store.takeFarReleases(next).due).toEqual([owed(ON_HOST)]);
	});

	test("one still being sent is not handed to another pass, however short the backoff", () => {
		lease(ON_HOST);
		store.reclaimStale(5_000, dead);
		store.takeFarReleases(5_000);
		expect(store.takeFarReleases(5_000 + FAR_RELEASE_BACKOFF_MS).due).toEqual([]);
		expect(store.takeFarReleases(5_000 + FAR_RELEASE_SEND_MS).due).toEqual([owed(ON_HOST)]);
	});

	test("contestFarReleases: what was sent for a lease handed back, and nothing sends it from then on", () => {
		const other: FarResource = { ...ON_HOST, remoteLeaseId: "R2" };
		expect(store.contestFarReleases([ON_HOST], 5_000)).toBe("untouched");
		for (const r of [ON_HOST, other]) lease(r);
		store.reclaimStale(5_000, dead);
		// never sent: simply dropped
		expect(store.contestFarReleases([ON_HOST], 5_000)).toBe("untouched");
		expect(store.takeFarReleases(5_000).due).toEqual([owed(other)]);
		expect(store.contestFarReleases([other], 5_000)).toBe("sending");
		store.unsentFarReleases([other]);
		expect(store.contestFarReleases([other], 5_000)).toBe("sent");
		expect(store.contestFarReleases([other], 5_000)).toBe("untouched");
	});

	test("contestFarReleases: one that has ended there is still known as sent", () => {
		lease(ON_HOST);
		store.reclaimStale(5_000, dead);
		store.takeFarReleases(5_000);
		store.settleFarReleases([ON_HOST]);
		expect(store.contestFarReleases([ON_HOST], 5_000)).toBe("sent");
	});

	test("reclaimStaleElsewhere takes only expired leases on devices elsewhere", () => {
		const far = lease(ON_HOST);
		const kept = [lease(HOSTED, 5_000).id, lease({ kind: "port", port: 1 }).id];
		expect(store.reclaimStaleElsewhere(5_000, dead)).toEqual([far.id]);
		const left = store.listLeases().map((l) => l.id);
		expect(left.sort()).toEqual(kept.sort());
	});
});

/** How a warden from before `boot_id` inserts a lease. */
const OLD_INSERT = `INSERT INTO leases (id, resource_key, resource, owner_key, owner, label, acquired_at, heartbeat_at, ttl_ms, pid, booted_by_owner, shared, claim_id)
	VALUES ('l_old', 'port:1', '{"kind":"port","port":1}', 'agent:s1', '{"kind":"agent","sessionId":"s1","cwd":"/tmp"}', NULL, 0, 0, 60000, 7, NULL, NULL, NULL)`;
