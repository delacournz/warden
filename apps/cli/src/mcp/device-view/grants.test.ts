import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Owner } from "@delacour/warden-core/types";
import { sweepHolders, takeHold } from "../../embed/holder";
import { type TestContext, testContext } from "../../testing";
import { createGrants, grantIdOf, type ViewGrant } from "./grants";

const contexts: TestContext[] = [];
afterEach(() => {
	for (const ctx of contexts.splice(0)) ctx.cleanup();
});

const ME: Owner = { kind: "agent", sessionId: "me", cwd: "/x" };

function setup() {
	const ctx = testContext([]);
	contexts.push(ctx);
	const env = { WARDEN_HOME: ctx.cwd };
	const time = { now: 1_000 };
	const living = new Set(["L1"]);
	const make = () => createGrants({ env, now: () => time.now, leaseExists: (id) => living.has(id) });
	return { env, time, living, make, dir: join(ctx.cwd, "embed", "views") };
}

function mint(grants: ReturnType<typeof createGrants>, grant: ViewGrant): string {
	const token = grants.mint(grant);
	if (!token.success) throw new Error(token.error);
	return token.data;
}

const lease = (caller: "session" | "process", leaseId = "L1"): ViewGrant => ({
	scope: "lease",
	leaseId,
	caller: caller === "session" ? { kind: "session", owner: ME } : { kind: "process" },
	owner: ME,
	mintedAt: 1_000,
});

describe("view grants", () => {
	test("a token is unguessable, never repeated, and resolves to what it was minted for", () => {
		const { make } = setup();
		const grants = make();
		const tokens = Array.from({ length: 20 }, () => mint(grants, lease("session")));
		expect(new Set(tokens).size).toBe(20);
		for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(grants.resolve(tokens[0] ?? "")).toEqual(lease("session"));
	});

	test("an unknown, empty or path-like token resolves to nothing", () => {
		const { make } = setup();
		const grants = make();
		mint(grants, lease("session"));
		for (const token of ["", "x", "../../warden", "A".repeat(43)]) expect(grants.resolve(token)).toBeUndefined();
	});

	test("an identified session's token works in another server process", () => {
		const { make } = setup();
		const token = mint(make(), lease("session"));
		expect(make().resolve(token)).toEqual(lease("session"));
	});

	test("so does one of a caller without a session: its host may send the view's calls to a sibling", () => {
		const { make } = setup();
		const user: Owner = { kind: "user", pid: 77, cwd: "/" };
		const one: ViewGrant = {
			scope: "lease",
			leaseId: "L1",
			caller: { kind: "process" },
			owner: user,
			mintedAt: 1_000,
		};
		const several: ViewGrant = {
			scope: "list",
			caller: { kind: "process" },
			claimed: [{ leaseId: "L1", owner: user }],
			mintedAt: 1_000,
		};
		for (const grant of [one, several]) expect(make().resolve(mint(make(), grant))).toEqual(grant);
	});

	test("the disk holds the token's hash only, readable by its owner alone", () => {
		const { make, dir } = setup();
		const token = mint(make(), lease("session"));
		const [file = ""] = readdirSync(dir);
		expect(file).not.toContain(token);
		expect(readFileSync(join(dir, file), "utf8")).not.toContain(token);
		expect(statSync(join(dir, file)).mode & 0o077).toBe(0);
		expect(statSync(dir).mode & 0o077).toBe(0);
	});

	test("a damaged record, or one of an unknown caller kind, is no grant", () => {
		const { make, dir } = setup();
		const token = mint(make(), lease("session"));
		const path = join(dir, readdirSync(dir)[0] ?? "");
		const stranger = JSON.stringify({ ...lease("session"), caller: { kind: "anyone" } });
		for (const text of ["", "{", "[]", "{}", '{"scope":"lease","leaseId":1}', stranger]) {
			writeFileSync(path, text);
			expect(make().resolve(token), text).toBeUndefined();
		}
	});

	test("a grant outlives its lease for a day, so the view can say the lease ended, then is swept", () => {
		const { make, time, living, dir } = setup();
		const token = mint(make(), lease("session"));
		living.clear();
		mint(make(), { ...lease("session", "L2"), mintedAt: time.now });
		expect(make().resolve(token)).toBeDefined();
		time.now += 25 * 3_600_000;
		mint(make(), { ...lease("session", "L2"), mintedAt: time.now });
		expect(make().resolve(token)).toBeUndefined();
		expect(readdirSync(dir)).toHaveLength(1);
	});

	test("a lease that lives for days keeps its grant", () => {
		const { make, time } = setup();
		const token = mint(make(), lease("session"));
		time.now += 72 * 3_600_000;
		mint(make(), { ...lease("session"), mintedAt: time.now });
		expect(make().resolve(token)).toBeDefined();
	});

	test("the embed service's own sweep leaves grants alone", () => {
		const { make, env } = setup();
		const token = mint(make(), lease("session"));
		takeHold(env, "gone", { sessionId: "s", viewerId: "v", pid: 1, at: 1 });
		sweepHolders(env, () => false);
		expect(make().resolve(token)).toBeDefined();
	});

	test("a grant's id is stable and does not give the token away", () => {
		const { make } = setup();
		const token = mint(make(), lease("session"));
		expect(grantIdOf(token)).toBe(grantIdOf(token));
		expect(grantIdOf(token)).toMatch(/^[0-9a-f]{16}$/);
	});
});
