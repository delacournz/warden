import { afterEach, describe, expect, test } from "bun:test";
import type { UiDevice } from "../../agent-ui/device";
import { type TestContext, testContext } from "../../testing";
import { runUiInProcess } from "../ui-run";
import { createProcessClaims } from "./claims";

const contexts: TestContext[] = [];
afterEach(() => {
	for (const ctx of contexts.splice(0)) ctx.cleanup();
});

const SIM = "AAAAAAAA-0000-4000-8000-000000000001";
const OTHER_SIM = "BBBBBBBB-0000-4000-8000-000000000002";

function context(): TestContext {
	const ctx = testContext([]);
	contexts.push(ctx);
	ctx.env = { WARDEN_HOME: ctx.cwd };
	return ctx;
}

const leaseIdOf = (ctx: TestContext, udid: string) =>
	ctx.db.listLeases().find((l) => l.resource.kind === "device" && l.resource.id === udid)?.id ?? "none";

describe("the leases a server process claimed for callers without a session", () => {
	test("a claim through its own ui tools is recorded with the owner it was made for", async () => {
		const ctx = context();
		const claims = createProcessClaims();
		await runUiInProcess(ctx, claims.note)(["status", "--udid", SIM, "--claim", "--json"], { kind: "unidentified" });
		const leaseId = leaseIdOf(ctx, SIM);
		expect(claims.ownerOf(leaseId)).toEqual(ctx.db.getLease(leaseId)?.owner);
	});

	test("using a lease it did not claim records nothing, though the owner has the same shape", async () => {
		const ctx = context();
		const elsewhere = createProcessClaims();
		await runUiInProcess(ctx, elsewhere.note)(["status", "--udid", SIM, "--claim", "--json"], { kind: "unidentified" });
		const claims = createProcessClaims();
		const run = runUiInProcess(ctx, claims.note);
		expect((await run(["status", "--udid", SIM, "--json"], { kind: "unidentified" })).exitCode).toBe(0);
		expect((await run(["status", "--udid", SIM, "--claim", "--json"], { kind: "unidentified" })).exitCode).toBe(0);
		expect(claims.ownerOf(leaseIdOf(ctx, SIM))).toBeUndefined();
	});

	test("what an identified session claims through the same process is not theirs", async () => {
		const ctx = context();
		const claims = createProcessClaims();
		const run = runUiInProcess(ctx, claims.note);
		await run(["status", "--udid", SIM, "--claim", "--json"], { kind: "session", sessionId: "s1" });
		await run(["status", "--udid", OTHER_SIM, "--claim", "--json"], { kind: "unidentified" });
		expect(claims.ownerOf(leaseIdOf(ctx, SIM))).toBeUndefined();
		expect(claims.ownerOf(leaseIdOf(ctx, OTHER_SIM))).toBeDefined();
	});

	test("every way of taking a lease counts, and only those", () => {
		const claims = createProcessClaims();
		const ctx = context();
		const device = (action: UiDevice["action"], n: number): UiDevice => {
			const lease = ctx.db.insertLease(
				{
					resource: { kind: "device", platform: "ios", id: `S${n}`, name: "s" },
					owner: { kind: "user", pid: 1, cwd: "/" },
					ttlMs: 1,
				},
				0
			);
			return { udid: `S${n}`, platform: "ios", name: "s", lease, action, source: "flag" };
		};
		const taken = (["claimed", "leased", "reclaimed", "own", "attached", "borrowed"] as const).filter((action, n) => {
			const used = device(action, n);
			claims.note(used, { kind: "unidentified" });
			return claims.ownerOf(used.lease.id) !== undefined;
		});
		expect(taken).toEqual(["claimed", "leased", "reclaimed"]);
	});
});
