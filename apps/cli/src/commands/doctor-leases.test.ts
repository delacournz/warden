import { afterEach, describe, expect, test } from "bun:test";
import { HOST_OWNER_ENV } from "@delacour/warden-core/hosts/registry";
import type { InventoryDevice, Owner, QueueEntry } from "@delacour/warden-core/types";
import { err, ok } from "@delacour/warden-types/result";
import { scriptedUi, type TestContext, testContext } from "../testing";
import { createDoctorCommand } from "./doctor";
import type { LeaseDoctorDeps } from "./doctor-leases";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

const OWNER: Owner = { kind: "agent", sessionId: "a", cwd: "/" };

function deps(
	inventory: { ios?: InventoryDevice[]; android?: InventoryDevice[] },
	calls: string[] = []
): LeaseDoctorDeps {
	return {
		inventory: async (platform) => {
			calls.push(`inventory ${platform}`);
			const devices = inventory[platform];
			return devices ? ok(devices) : err(`${platform} tools missing`);
		},
		pidAlive: () => false,
		markerFs: { readText: () => undefined, writeText: () => {}, isDir: () => false },
	};
}

function run(argv: string[], d: LeaseDoctorDeps) {
	ctx = testContext(argv);
	const command = createDoctorCommand({
		helper: {} as never,
		fetch: async () => {
			throw new Error("no fetch");
		},
		leases: d,
	});
	return { c: ctx, command };
}

const json = (c: TestContext) => JSON.parse(c.stdout.join("\n"));

describe("warden doctor --leases", () => {
	test("clean registry: exit 0, no findings", async () => {
		const { c, command } = run(["--leases", "--json"], deps({ ios: [], android: [] }));
		expect(await command.run(c)).toBe(0);
		expect(json(c)).toMatchObject({ ok: true, findings: [], fixed: 0 });
	});

	test("drift without --fix: exit 1, reported, registry unchanged", async () => {
		const { c, command } = run(["--leases", "--json"], deps({ ios: [], android: [] }));
		const lease = c.db.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "GONE", name: "n" }, owner: OWNER, ttlMs: 60_000 },
			c.now()
		);
		expect(await command.run(c)).toBe(1);
		const out = json(c);
		expect(out.ok).toBe(false);
		expect(out.findings[0]).toMatchObject({
			kind: "lease_missing_device",
			severity: "drift",
			fixable: true,
			fixed: false,
		});
		expect(c.db.getLease(lease.id)).toBeDefined();
	});

	test("--fix deletes the dead lease, exits 0, and asks no provider to shut down or delete anything", async () => {
		const calls: string[] = [];
		const { c, command } = run(["--leases", "--fix", "--json"], deps({ ios: [], android: [] }, calls));
		const lease = c.db.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "GONE", name: "n" }, owner: OWNER, ttlMs: 60_000 },
			c.now()
		);
		let execs = 0;
		c.exec = async () => {
			execs++;
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		expect(await command.run(c)).toBe(0);
		expect(json(c)).toMatchObject({ ok: true, fixed: 1 });
		expect(c.db.getLease(lease.id)).toBeUndefined();
		expect(execs).toBe(0);
		expect(calls.sort()).toEqual(["inventory android", "inventory ios"]);
	});

	test("an unfixable drift (untracked booted sim) stays: exit 1 even with --fix", async () => {
		const naked: InventoryDevice = {
			platform: "ios",
			id: "N",
			name: "warden-iphone-17-1",
			state: "booted",
			wardenCreated: false,
		};
		const { c, command } = run(["--leases", "--fix", "--json"], deps({ ios: [naked], android: [] }));
		expect(await command.run(c)).toBe(1);
		expect(json(c).findings[0]).toMatchObject({ kind: "untracked_booted", fixable: false, fixed: false });
	});

	test("an unreadable inventory skips that platform and says so", async () => {
		const { c, command } = run(["--leases", "--json"], deps({ ios: [] }));
		c.db.insertLease(
			{
				resource: { kind: "device", platform: "android", id: "emulator-5554", name: "n" },
				owner: OWNER,
				ttlMs: 60_000,
			},
			c.now()
		);
		expect(await command.run(c)).toBe(0);
		expect(json(c).skipped[0]).toContain("android: inventory unavailable");
	});

	describe("a dead queue row through __host-serve", () => {
		const ME: Owner = { kind: "host", machineId: "m1", user: "me" };
		const THEM: Owner = { kind: "host", machineId: "m2", user: "them" };
		const row = (id: string, owner: Owner, pid: number): QueueEntry => ({
			id,
			platform: "ios",
			profile: "p",
			units: 1,
			priority: 0,
			enqueuedAt: 0,
			heartbeatAt: 0,
			owner,
			pid,
		});

		test("shows the caller its own row's pid and hides another owner's", async () => {
			const { c, command } = run(["--leases", "--json"], deps({ ios: [], android: [] }));
			c.env[HOST_OWNER_ENV] = JSON.stringify({ machineId: "m1", user: "me" });
			c.db.enqueue(row("mine", ME, 111));
			c.db.enqueue(row("theirs", THEM, 222));
			expect(await command.run(c)).toBe(1);
			const findings = json(c).findings;
			const mine = findings.find((f: { queueId?: string }) => f.queueId === "mine");
			const theirs = findings.find((f: { queueId?: string }) => f.queueId === "theirs");
			expect(mine).toMatchObject({ kind: "dead_queue_row", pid: 111 });
			expect(mine.message).toContain("111");
			expect(theirs.kind).toBe("dead_queue_row");
			expect(theirs).not.toHaveProperty("pid");
			expect(theirs.message).not.toContain("222");
			expect(c.stdout.join("\n")).not.toContain("222");
		});

		test("hides every pid when the caller cannot be read, and still fixes the row", async () => {
			const { c, command } = run(["--leases", "--fix", "--json"], deps({ ios: [], android: [] }));
			c.env[HOST_OWNER_ENV] = "not json";
			c.db.enqueue(row("theirs", THEM, 222));
			expect(await command.run(c)).toBe(0);
			const [finding] = json(c).findings;
			expect(finding).toMatchObject({ kind: "dead_queue_row", queueId: "theirs", fixed: true });
			expect(finding).not.toHaveProperty("pid");
			expect(c.stdout.join("\n")).not.toContain("222");
		});

		test("on the host itself every pid is shown", async () => {
			const { c, command } = run(["--leases", "--json"], deps({ ios: [], android: [] }));
			c.db.enqueue(row("theirs", THEM, 222));
			expect(await command.run(c)).toBe(1);
			expect(json(c).findings[0]).toMatchObject({ kind: "dead_queue_row", pid: 222 });
		});
	});

	test("text: piped, each line says it is fixable; at a terminal findings sit under their kind and --fix is said once", async () => {
		const lease = { resource: { kind: "device", platform: "ios", id: "GONE", name: "n" }, owner: OWNER } as const;
		const piped = run(["--leases"], deps({ ios: [], android: [] }));
		piped.c.db.insertLease({ ...lease, ttlMs: 60_000 }, piped.c.now());
		expect(await piped.command.run(piped.c)).toBe(1);
		expect(piped.c.stdout.join("\n")).toMatch(/^✗ lease .* no longer exists \(fixable: --fix\)$/);
		expect(piped.c.stderr).toEqual([]);
		piped.c.cleanup();
		const { c, command } = run(["--leases"], deps({ ios: [], android: [] }));
		c.ui = scriptedUi({ rich: true, columns: 120 });
		c.db.insertLease({ ...lease, ttlMs: 60_000 }, c.now());
		expect(await command.run(c)).toBe(1);
		expect(c.stdout.join("\n")).toMatch(/^lease_missing_device\n {2}✗ lease /);
		expect(c.stdout.join("\n")).not.toContain("--fix");
		expect(c.stderr.at(-1)).toContain("1 finding · 1 fixable: warden doctor --leases --fix");
	});

	test("at a terminal: a spinner while the inventories are read; an unread platform is named in the last line", async () => {
		const { c, command } = run(["--leases"], deps({ android: [] }));
		const ui = scriptedUi({ rich: true, columns: 120 });
		c.ui = ui;
		expect(await command.run(c)).toBe(0);
		expect(ui.events).toEqual(["spin: checking leases…", "stop"]);
		expect(c.stderr.at(-1)).toBe("! 0 findings · ios not checked");
	});

	test("--fix without --leases is a usage error", async () => {
		const { c, command } = run(["--fix"], deps({}));
		expect(await command.run(c)).toBe(2);
		expect(c.stderr.join("\n")).toContain("--fix needs --leases");
	});
});
