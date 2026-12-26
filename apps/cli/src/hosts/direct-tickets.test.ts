import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { wardenHome } from "@delacour/warden-core/store";
import type { ApiError, DirectTicket } from "../remote/api.types";
import { type TestContext, testContext } from "../testing";
import { dropTicket, lastDirectUrl, type Minted, type TicketHolder, ticketSource } from "./direct-tickets";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const TICKET = `wdt_${"t".repeat(43)}`;
const directUrl = "ws://100.64.0.1:47600";
const holder: TicketHolder = { apiUrl: "https://api.test", token: "sess-secret", organization: "o1", machine: "m1" };

function setup(answer: DirectTicket | ApiError = { ticket: TICKET, expiresAt: 300_000, directUrl }) {
	const ctx = testContext([]);
	ctxs.push(ctx);
	const { env } = ctx;
	const asked: [string, string][] = [];
	const clock = { now: 0 };
	const source = (who: Partial<TicketHolder> = {}, hostId = "h1") =>
		ticketSource({
			env,
			hostId,
			holder: { ...holder, ...who },
			now: () => clock.now,
			api: {
				createDirectTicket: async (id, machine) => {
					asked.push([id, machine]);
					return "ticket" in answer ? { success: true, data: answer } : { success: false, error: answer };
				},
			},
		});
	const dir = join(wardenHome(env), "hosts", "tickets");
	return { env, asked, clock, source, dir, file: join(dir, "h1.json") };
}

describe("kept tickets", () => {
	test("minted for this machine, kept 0600, and used by the next command", async () => {
		const h = setup();
		expect(h.source().cached()).toBeUndefined();
		expect(await h.source().mint()).toMatchObject({ kind: "ticket", ticket: { ticket: TICKET } });
		expect(h.asked).toEqual([["h1", "m1"]]);
		expect(h.source().cached()).toMatchObject({ ticket: TICKET, directUrl });
		expect(statSync(h.file).mode & 0o777).toBe(0o600);
		expect(statSync(h.dir).mode & 0o777).toBe(0o700);
		expect(readdirSync(h.dir)).toEqual(["h1.json"]);
		// the session it belongs to is only there as a hash
		expect(readFileSync(h.file, "utf8")).not.toContain("sess-secret");
		expect(lastDirectUrl(h.env, "h1")).toBe(directUrl);
	});

	test("not used near its end", async () => {
		const h = setup();
		await h.source().mint();
		h.clock.now = 269_999;
		expect(h.source().cached()).toBeDefined();
		h.clock.now = 270_000;
		expect(h.source().cached()).toBeUndefined();
	});

	test("another session, org, machine or api never uses it", async () => {
		const h = setup();
		await h.source().mint();
		for (const who of [
			{ token: "other" },
			{ organization: "o2" },
			{ organization: undefined },
			{ machine: "m2" },
			{ apiUrl: "https://staging.test" },
		]) {
			expect(h.source(who).cached()).toBeUndefined();
		}
		expect(h.source().cached()).toBeDefined();
	});

	test("a file that is not a ticket is no ticket", async () => {
		const h = setup();
		await h.source().mint();
		const good: unknown = JSON.parse(readFileSync(h.file, "utf8"));
		for (const bad of ["", "null", "[]", JSON.stringify({ ...Object(good), ticket: "wdt_x\r\nCookie: a" })]) {
			writeFileSync(h.file, bad);
			expect(h.source().cached()).toBeUndefined();
		}
	});

	test("dropped once refused; dropping none is fine", async () => {
		const h = setup();
		await h.source().mint();
		h.source().drop();
		expect(h.source().cached()).toBeUndefined();
		dropTicket(h.env, "h1");
	});

	test("a runner id that is no file name is minted for but never written", async () => {
		const h = setup();
		expect(await h.source({}, "../../h1").mint()).toMatchObject({ kind: "ticket" });
		expect(() => readdirSync(h.dir)).toThrow();
	});
});

describe("a mint the API refuses", () => {
	const http = (code: string, status = 409): ApiError => ({ kind: "http", status, code, message: "why\nnot" });
	const cases: [ApiError, Minted][] = [
		[
			{ kind: "unauthorized", message: "x" },
			{ kind: "failed", failure: { kind: "session" } },
		],
		[
			{ kind: "forbidden", message: "x" },
			{ kind: "failed", failure: { kind: "no-access" } },
		],
		[
			{ kind: "not_found", message: "x" },
			{ kind: "failed", failure: { kind: "no-access" } },
		],
		[http("HOST_NOT_DIRECT"), { kind: "not-direct" }],
		[http("HOST_PAUSED"), { kind: "failed", failure: { kind: "paused" } }],
		[http("HOST_OFFLINE"), { kind: "unavailable", failure: { kind: "offline" } }],
		[http("HOST_DIRECT_UNAVAILABLE"), { kind: "unavailable", failure: { kind: "tailnet-off" } }],
		[http("RATE_LIMITED", 429), { kind: "failed", failure: { kind: "ticket", why: "why not" } }],
	];
	test.each(cases)("%j", async (error, minted) => {
		const h = setup(error);
		expect(await h.source().mint()).toEqual(minted);
		expect(h.source().cached()).toBeUndefined();
	});

	test("something that is not a ticket is not sent anywhere", async () => {
		const h = setup({ ticket: "sess-secret", expiresAt: 300_000, directUrl });
		expect(await h.source().mint()).toMatchObject({ kind: "failed", failure: { kind: "ticket" } });
		expect(h.source().cached()).toBeUndefined();
	});
});
