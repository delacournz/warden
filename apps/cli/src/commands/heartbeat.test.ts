import { afterEach, describe, expect, test } from "bun:test";
import { Store } from "@delacour/warden-core/store";
import type { Owner } from "@delacour/warden-core/types";
import { OWNER_ENV } from "../simctl.testing";
import { type TestContext, testContext } from "../testing";
import { heartbeatCommand } from "./heartbeat";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

const me: Owner = { kind: "agent", sessionId: "me", cwd: "/" };
const other: Owner = { kind: "agent", sessionId: "other", cwd: "/" };

describe("warden heartbeat", () => {
	test("by id, --mine, --session", async () => {
		let clock = 1_000;
		ctx = testContext([], { now: () => clock });
		ctx.env = { ...ctx.env, ...OWNER_ENV };
		const a = ctx.db.insertLease({ resource: { kind: "port", port: 1 }, owner: me, ttlMs: 10 }, 0);
		const b = ctx.db.insertLease({ resource: { kind: "port", port: 2 }, owner: other, ttlMs: 10 }, 0);

		ctx.argv = [a.id, "--json"];
		expect(await heartbeatCommand.run(ctx)).toBe(0);
		expect(ctx.db.getLease(a.id)?.heartbeatAt).toBe(1_000);
		expect(JSON.parse(ctx.stdout.join("\n"))).toEqual({ heartbeat: [a.id], unknown: [] });

		clock = 2_000;
		ctx.argv = ["--mine"];
		expect(await heartbeatCommand.run(ctx)).toBe(0);
		expect(ctx.db.getLease(a.id)?.heartbeatAt).toBe(2_000);
		expect(ctx.db.getLease(b.id)?.heartbeatAt).toBe(0);

		ctx.argv = ["--session", "other"];
		expect(await heartbeatCommand.run(ctx)).toBe(0);
		expect(ctx.db.getLease(b.id)?.heartbeatAt).toBe(2_000);
	});

	test("--udid selects device leases", async () => {
		ctx = testContext([], { now: () => 5_000 });
		const a = ctx.db.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "U1", name: "u1" }, owner: me, ttlMs: 10 },
			0
		);
		ctx.argv = ["--udid", "U1", "--json"];
		expect(await heartbeatCommand.run(ctx)).toBe(0);
		expect(JSON.parse(ctx.stdout.join("\n"))).toEqual({ heartbeat: [a.id], unknown: [] });
	});

	test("unknown id / nothing selected → exit 1", async () => {
		ctx = testContext(["l_gone"]);
		expect(await heartbeatCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("no lease for l_gone");
		ctx.argv = [];
		expect(await heartbeatCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("nothing selected");
	});
});

test("a lease from before a reboot is not renewed: unknown, exit 1, so its holder knows it is gone", async () => {
	ctx = testContext([], { now: () => 1_000 });
	ctx.env = { ...ctx.env, ...OWNER_ENV };
	const before = new Store(ctx.db.db, () => "bootsession:before");
	const old = before.insertLease({ resource: { kind: "port", port: 1 }, owner: me, ttlMs: 10_000 }, 0);
	const mine = ctx.db.insertLease({ resource: { kind: "port", port: 2 }, owner: me, ttlMs: 10_000 }, 0);
	ctx.argv = ["--mine", "--json"];
	expect(await heartbeatCommand.run(ctx)).toBe(1);
	expect(JSON.parse(ctx.stdout.join("\n"))).toEqual({ heartbeat: [mine.id], unknown: [old.id] });
	expect(ctx.stderr.join("\n")).toContain(`${old.id} ended when this machine restarted`);
	expect(ctx.db.getLease(old.id)?.heartbeatAt).toBe(0);
});
