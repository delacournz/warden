import { afterEach, describe, expect, test } from "bun:test";
import type { ResolvedIce } from "../stream/ice";
import { type TestContext, testContext } from "../testing";
import { FAKE_RTC_ICE, FAKE_TURN_CREDENTIAL, fakeServer } from "./api.testing";
import { withCloudIce } from "./ice";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

function setup(loggedIn: boolean) {
	const server = fakeServer();
	const ctx = testContext([], { fetch: server.fetch });
	ctxs.push(ctx);
	if (loggedIn) ctx.env = { ...ctx.env, WARDEN_API_URL: "https://api.test", WARDEN_TOKEN: server.token };
	const iceCalls = () => server.calls.filter((c) => c.path === "/v1/rtc/ice");
	return { ctx, server, iceCalls };
}

const AUTO: ResolvedIce = { mode: "auto", servers: [] };
const TURN: ResolvedIce = { mode: "auto", servers: [], turn: true };
const BYO = { urls: ["turn:mine:3478"], username: "me", credential: "mine" };

describe("withCloudIce", () => {
	test("lan never calls warden cloud, logged in or not", async () => {
		const { ctx, iceCalls } = setup(true);
		const lan: ResolvedIce = { mode: "lan", servers: [] };
		expect(await withCloudIce(ctx, lan)).toEqual({ success: true, data: lan });
		expect(iceCalls()).toEqual([]);
	});

	test("turn while logged out is an error naming warden login", async () => {
		const { ctx, iceCalls } = setup(false);
		const r = await withCloudIce(ctx, TURN);
		expect(r.success).toBe(false);
		expect(!r.success && r.error.message).toContain("warden login");
		expect(!r.success && r.error.code).toBe("USAGE");
		expect(iceCalls()).toEqual([]);
	});

	test("turn logged in: warden cloud's servers join any BYO ones; the stream stays auto", async () => {
		const { ctx, iceCalls } = setup(true);
		const r = await withCloudIce(ctx, { ...TURN, servers: [BYO] });
		expect(r).toEqual({
			success: true,
			data: { mode: "auto", servers: [BYO, ...FAKE_RTC_ICE.iceServers], turn: true, cloudTurn: true },
		});
		expect(iceCalls()).toHaveLength(1);
	});

	test("turn when warden cloud can't mint servers is an error with the API's reason, never a credential", async () => {
		const { ctx, server } = setup(true);
		server.rtcIce = { status: 503, body: { success: false, error: "TURN is not configured", code: "RTC_UNAVAILABLE" } };
		const r = await withCloudIce(ctx, TURN);
		expect(r.success).toBe(false);
		expect(!r.success && r.error.message).toContain("TURN is not configured");
	});

	test("auto logged out: unchanged, no call", async () => {
		const { ctx, iceCalls } = setup(false);
		expect(await withCloudIce(ctx, AUTO)).toEqual({ success: true, data: AUTO });
		expect(iceCalls()).toEqual([]);
	});

	test("auto logged in adds warden cloud TURN", async () => {
		const { ctx } = setup(true);
		const r = await withCloudIce(ctx, AUTO);
		expect(r.success && r.data).toEqual({ mode: "auto", servers: FAKE_RTC_ICE.iceServers, cloudTurn: true });
	});

	test("auto is best effort: an API that 404s, 503s or hangs leaves STUN as it was, silently", async () => {
		for (const status of [404, 503]) {
			const { ctx, server } = setup(true);
			server.rtcIce = { status, body: { success: false, error: "nope", code: "NOT_FOUND" } };
			expect(await withCloudIce(ctx, AUTO)).toEqual({ success: true, data: AUTO });
			expect(ctx.stderr).toEqual([]);
		}
		const { ctx } = setup(true);
		ctx.fetch = () => new Promise<Response>(() => undefined);
		const started = Date.now();
		expect(await withCloudIce(ctx, AUTO, { timeoutMs: 20 })).toEqual({ success: true, data: AUTO });
		expect(Date.now() - started).toBeLessThan(1000);
	});

	test("a turn timeout is an error; no output ever carries the credential", async () => {
		const { ctx } = setup(true);
		ctx.fetch = () => new Promise<Response>(() => undefined);
		const r = await withCloudIce(ctx, TURN, { timeoutMs: 20 });
		expect(r.success).toBe(false);
		expect(JSON.stringify(r)).not.toContain(FAKE_TURN_CREDENTIAL);
		expect(ctx.stderr.join("") + ctx.stdout.join("")).not.toContain(FAKE_TURN_CREDENTIAL);
	});
});
