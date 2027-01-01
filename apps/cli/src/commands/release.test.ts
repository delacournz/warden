import { afterEach, describe, expect, test } from "bun:test";
import { Store } from "@delacour/warden-core/store";
import type { Owner } from "@delacour/warden-core/types";
import { expectContract } from "../contracts/contracts.testing";
import { fakeSimctl, OWNER_ENV } from "../simctl.testing";
import { scriptedUi, type TestContext, testContext } from "../testing";
import { releaseCommand } from "./release";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

const me: Owner = { kind: "agent", sessionId: "me", cwd: "/" };
const other: Owner = { kind: "agent", sessionId: "other", cwd: "/" };

function setup(argv: string[], calls: string[][] = []): TestContext {
	ctx = testContext(argv, { exec: fakeSimctl([], calls) });
	ctx.env = { ...ctx.env, ...OWNER_ENV };
	return ctx;
}

function lease(c: TestContext, id: string, owner: Owner = me) {
	return c.db.insertLease(
		{ resource: { kind: "device", platform: "ios", id, name: `warden-iphone-17-${id}` }, owner, ttlMs: 60_000 },
		c.now()
	);
}

describe("warden release", () => {
	test("by lease id", async () => {
		const c = setup([]);
		const a = lease(c, "U1");
		const b = lease(c, "U2");
		c.argv = [a.id, "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(c.db.listLeases().map((l) => l.id)).toEqual([b.id]);
		expect(JSON.parse(c.stdout.join("\n")).released).toEqual([a.id]);
		expectContract("warden.release", JSON.parse(c.stdout.join("\n")), { name: "by-id" });
	});

	test("--udid, --mine, --session", async () => {
		const c = setup([]);
		lease(c, "U1");
		lease(c, "U2");
		lease(c, "U3", other);
		c.argv = ["--udid", "U1"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(c.db.listLeases()).toHaveLength(2);
		c.argv = ["--mine"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(c.db.listLeases().map((l) => l.resource)).toMatchObject([{ id: "U3" }]);
		c.argv = ["--session", "other"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(c.db.listLeases()).toEqual([]);
	});

	test("--mine --label releases only this owner's leases with that label", async () => {
		const c = setup([]);
		const labelled = (id: string, label: string, owner: Owner = me) =>
			c.db.insertLease(
				{
					resource: { kind: "device", platform: "ios", id, name: id },
					owner,
					ttlMs: 60_000,
					label,
				},
				c.now()
			);
		const a = labelled("U1", "sub-a");
		labelled("U2", "sub-b");
		labelled("U3", "sub-a", other);
		lease(c, "U4");
		c.argv = ["--mine", "--label", "sub-a", "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(JSON.parse(c.stdout.join("\n")).released).toEqual([a.id]);
		expect(c.db.listLeases()).toHaveLength(3);
	});

	test("--shutdown only shuts down warden-created devices", async () => {
		const calls: string[][] = [];
		const c = setup([], calls);
		c.env = { ...c.env, WARDEN_EPHEMERAL: "0" };
		c.db.recordDevice({ platform: "ios", id: "U1", name: "warden-iphone-17-1", profile: "iphone-17" }, 0);
		lease(c, "U1");
		lease(c, "FOREIGN");
		c.argv = ["--mine", "--shutdown", "--json"];
		const ui = scriptedUi();
		c.ui = ui;
		expect(await releaseCommand.run(c)).toBe(0);
		expect(ui.events).toEqual(["spin: shutting down 2 device(s)…", "ok: shut down U1", "stop"]);
		const shutdowns = calls.filter((x) => x[2] === "shutdown").map((x) => x[3]);
		expect(shutdowns).toEqual(["U1"]);
		const out = JSON.parse(c.stdout.join("\n"));
		expect(out.shutdown).toEqual(["U1"]);
		expect(out.notes.join(" ")).toContain("FOREIGN");
		expectContract("warden.release", out, { name: "quarantined-with-notes" });
		expect(c.db.listDevices("ios")[0]?.lastUsedAt).toBe(c.now());
	});

	test("--shutdown deletes an ephemeral warden sim and reports it", async () => {
		const calls: string[][] = [];
		const c = setup([], calls);
		c.db.recordDevice({ platform: "ios", id: "U1", name: "warden-iphone-17-1", profile: "iphone-17" }, 0);
		lease(c, "U1");
		c.argv = ["--mine", "--shutdown", "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(calls.filter((x) => x[2] === "delete").map((x) => x[3])).toEqual(["U1"]);
		expect(JSON.parse(c.stdout.join("\n")).deleted).toEqual(["U1"]);
		expect(c.db.listDevices("ios")).toEqual([]);
	});

	test("--bad --shutdown quarantines first, so the bad sim is kept, not deleted", async () => {
		const calls: string[][] = [];
		const c = setup([], calls);
		c.db.recordDevice({ platform: "ios", id: "U1", name: "warden-iphone-17-1", profile: "iphone-17" }, 0);
		lease(c, "U1");
		c.argv = ["--mine", "--shutdown", "--bad", "frozen", "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(calls.filter((x) => x[2] === "delete")).toEqual([]);
		const out = JSON.parse(c.stdout.join("\n"));
		expect(out.quarantined).toEqual(["U1"]);
		expect(out.deleted).toEqual([]);
		expect(c.db.listDevices("ios")[0]).toMatchObject({ id: "U1", quarantineReason: "frozen" });
	});

	test("--udid is repeatable; no spinner without --shutdown", async () => {
		const c = setup([]);
		lease(c, "U1");
		lease(c, "U2");
		lease(c, "U3");
		const ui = scriptedUi();
		c.ui = ui;
		c.argv = ["--udid", "U1", "--udid", "U3", "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(c.db.listLeases().map((l) => l.resource)).toMatchObject([{ id: "U2" }]);
		expect(ui.events).toEqual([]);
	});

	test("no selector / unknown id / unknown option → exit 1", async () => {
		const c = setup([]);
		expect(await releaseCommand.run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("nothing selected");
		c.argv = ["--mine", "--bogus"];
		expect(await releaseCommand.run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("unknown option '--bogus'");
		c.argv = ["l_nope"];
		expect(await releaseCommand.run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("l_nope");
	});

	test("--bad releases and quarantines a warden device, with the reason", async () => {
		const c = setup([]);
		c.db.recordDevice({ platform: "ios", id: "U1", name: "warden-iphone-17-1", profile: "iphone-17" }, 0);
		lease(c, "U1");
		c.argv = ["--mine", "--bad", "dictation loop", "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(c.db.listLeases()).toEqual([]);
		expect(c.db.listDevices()[0]).toMatchObject({ id: "U1", quarantineReason: "dictation loop" });
		expect(JSON.parse(c.stdout.join("\n")).quarantined).toEqual(["U1"]);
	});

	test("--bad without a reason still quarantines; foreign devices are only released", async () => {
		const c = setup([]);
		const foreign = c.db.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "FOREIGN", name: "My iPhone" }, owner: me, ttlMs: 60_000 },
			c.now()
		);
		lease(c, "2");
		c.argv = ["--mine", "--bad", "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(c.db.getLease(foreign.id)).toBeUndefined();
		expect(c.db.listDevices().map((d) => d.id)).toEqual(["2"]);
		const out = JSON.parse(c.stdout.join("\n"));
		expect(out.quarantined).toEqual(["2"]);
		expect(out.notes.join(" ")).toContain("FOREIGN");
	});

	test("nothing selected in a terminal: pick leases from a menu (own ones ticked)", async () => {
		const c = setup([]);
		const mine = lease(c, "U1");
		const theirs = lease(c, "U2", other);
		const ui = scriptedUi({ interactive: true, multiselect: [[mine.id]] });
		c.ui = ui;
		expect(await releaseCommand.run(c)).toBe(0);
		expect(ui.events).toContain(`multiselect: Release which leases? [*${mine.id} +${theirs.id}]`);
		expect(c.db.listLeases().map((l) => l.id)).toEqual([theirs.id]);
	});

	test("menu cancelled or empty: nothing released, exit 1 / 0", async () => {
		const c = setup([]);
		const mine = lease(c, "U1");
		const ui = scriptedUi({ interactive: true, multiselect: [undefined, []] });
		c.ui = ui;
		expect(await releaseCommand.run(c)).toBe(1);
		expect(ui.events).toContain("cancelled: Aborted.");
		expect(await releaseCommand.run(c)).toBe(0);
		expect(c.db.listLeases().map((l) => l.id)).toEqual([mine.id]);
	});

	test("nothing selected with --json or no leases: still a usage error", async () => {
		const c = setup(["--json"]);
		c.ui = scriptedUi({ interactive: true });
		expect(await releaseCommand.run(c)).toBe(1);
		lease(c, "U1");
		expect(await releaseCommand.run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("nothing selected");
	});

	test("--shutdown on a physical lease sends no shutdown argv and says why", async () => {
		const calls: string[][] = [];
		const c = setup([], calls);
		const phone = c.db.insertLease(
			{
				resource: { kind: "device", platform: "android", id: "P1", name: "Pixel", physical: { transport: "usb" } },
				owner: me,
				ttlMs: 60_000,
				bootedByOwner: true,
			},
			c.now()
		);
		c.argv = [phone.id, "--shutdown", "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		const out = JSON.parse(c.stdout.join("\n"));
		expect(out.released).toEqual([phone.id]);
		expect(out.shutdown).toEqual([]);
		expect(out.notes.join("\n")).toContain("never shut down");
		expect(calls.filter((x) => x.includes("shutdown") || x.includes("emu") || x.includes("kill"))).toEqual([]);
	});
});

describe("warden release --all", () => {
	test("releases every lease whoever holds it, and says whose each was", async () => {
		const c = setup([]);
		const mine = lease(c, "U1");
		const theirs = lease(c, "U2", other);
		const port = c.db.insertLease({ resource: { kind: "port", port: 8091 }, owner: other, ttlMs: 1 }, 0);
		c.argv = ["--all"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(c.db.listLeases()).toEqual([]);
		expect(c.stderr.join("\n")).toContain("releasing every lease on this machine, whoever holds it (3 leases)");
		const text = c.stdout.join("\n");
		for (const l of [mine, theirs, port]) expect(text).toContain(l.id);
		expect(text).toContain("agent me");
		expect(text).toContain("agent other");
		expect(text).toContain("port 8091");
	});

	test("--json lists each lease with its resource, owner and state", async () => {
		const c = setup([]);
		const theirs = lease(c, "U2", other);
		const port = c.db.insertLease({ resource: { kind: "port", port: 8091 }, owner: me, ttlMs: 1 }, 0);
		c.argv = ["--all", "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		const out = JSON.parse(c.stdout.join("\n"));
		expect(out.all).toBe(true);
		expect([...out.released].sort()).toEqual([theirs.id, port.id].sort());
		expect(out.leases).toContainEqual({
			leaseId: theirs.id,
			resource: "device:ios:U2",
			owner: "agent other",
			state: "alive",
		});
		expect(out.leases).toContainEqual({ leaseId: port.id, resource: "port:8091", owner: "agent me", state: "stale" });
		expectContract("warden.release", out);
	});

	test("nothing leased: exit 0, an empty list", async () => {
		const c = setup(["--all", "--json"]);
		expect(await releaseCommand.run(c)).toBe(0);
		expect(JSON.parse(c.stdout.join("\n"))).toMatchObject({ all: true, released: [], leases: [] });
	});

	test("--shutdown shuts down other owners' warden devices, never a foreign one", async () => {
		const calls: string[][] = [];
		const c = setup([], calls);
		c.env = { ...c.env, WARDEN_EPHEMERAL: "0" };
		c.db.recordDevice({ platform: "ios", id: "U1", name: "warden-iphone-17-1", profile: "iphone-17" }, 0);
		lease(c, "U1", other);
		lease(c, "FOREIGN", other);
		c.argv = ["--all", "--shutdown", "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(calls.filter((x) => x[2] === "shutdown").map((x) => x[3])).toEqual(["U1"]);
		expect(JSON.parse(c.stdout.join("\n")).shutdown).toEqual(["U1"]);
		expect(c.db.listLeases()).toEqual([]);
	});

	test("--shutdown leaves the device of a lease that ended at a reboot: it went down with the machine", async () => {
		const calls: string[][] = [];
		const c = setup([], calls);
		c.db.recordDevice({ platform: "ios", id: "U1", name: "warden-iphone-17-1", profile: "iphone-17" }, 0);
		new Store(c.db.db, () => "bootsession:before").insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "U1", name: "warden-iphone-17-1" },
				owner: other,
				ttlMs: 60_000,
				bootedByOwner: true,
			},
			c.now()
		);
		c.argv = ["--all", "--shutdown", "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(calls.filter((x) => x[2] === "shutdown" || x[2] === "delete")).toEqual([]);
		expect(JSON.parse(c.stdout.join("\n")).leases).toMatchObject([{ state: "stale" }]);
		expect(c.db.listLeases()).toEqual([]);
		expect(c.db.listDevices("ios").map((d) => d.id)).toEqual(["U1"]);
	});

	test("with another selector it is refused and nothing is released", async () => {
		const c = setup([]);
		const mine = lease(c, "U1");
		for (const extra of [[mine.id], ["--mine"], ["--udid", "U1"], ["--session", "me"], ["--label", "x"]]) {
			c.argv = ["--all", ...extra];
			expect(await releaseCommand.run(c)).toBe(1);
		}
		expect(c.stderr.join("\n")).toContain("--all releases every lease on this machine");
		expect(c.db.listLeases()).toHaveLength(1);
	});

	test("--mine still releases only the caller's", async () => {
		const c = setup([]);
		lease(c, "U1");
		const theirs = lease(c, "U2", other);
		c.argv = ["--mine", "--json"];
		expect(await releaseCommand.run(c)).toBe(0);
		expect(c.db.listLeases().map((l) => l.id)).toEqual([theirs.id]);
		expect(JSON.parse(c.stdout.join("\n"))).not.toHaveProperty("all");
	});
});
