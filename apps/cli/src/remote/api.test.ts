import { describe, expect, test } from "bun:test";
import { createWardenApi, type Fetch, WARDEN_CLI_CLIENT_ID } from "./api";
import type { Billing, DeviceTokenPoll, Me, RelayHost, RemoteDevice } from "./api.types";

type Call = { method: string; url: string; headers: Record<string, string>; body?: unknown };

type Body = Record<string, unknown> | undefined;

function fakeFetch(routes: Record<string, (body: Body) => Response>, calls: Call[] = []): Fetch {
	return async (input, init) => {
		const method = init?.method ?? "GET";
		const headers = Object.fromEntries(new Headers(init?.headers).entries());
		const body: Body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		calls.push({ method, url: input, headers, body });
		const route = routes[`${method} ${new URL(input).pathname}`];
		return route ? route(body) : new Response("nope", { status: 404 });
	};
}

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

describe("warden api client", () => {
	test("device code: maps snake_case and sends the CLI client id", async () => {
		const calls: Call[] = [];
		const api = createWardenApi({
			baseUrl: "https://api.test/",
			fetch: fakeFetch(
				{
					"POST /api/auth/device/code": () =>
						json({
							device_code: "dc",
							user_code: "ABCD-EFGH",
							verification_uri: "https://app.test/device",
							verification_uri_complete: "https://app.test/device?user_code=ABCD-EFGH",
							expires_in: 900,
							interval: 5,
						}),
				},
				calls
			),
		});
		const r = await api.deviceCode();
		expect(r).toEqual({
			success: true,
			data: {
				deviceCode: "dc",
				userCode: "ABCD-EFGH",
				verificationUri: "https://app.test/device",
				verificationUriComplete: "https://app.test/device?user_code=ABCD-EFGH",
				expiresIn: 900,
				interval: 5,
			},
		});
		expect(calls[0]?.url).toBe("https://api.test/api/auth/device/code");
		expect(calls[0]?.body).toEqual({ client_id: WARDEN_CLI_CLIENT_ID });
	});

	test("device token: each RFC 8628 outcome", async () => {
		const outcomes: Array<[Response, DeviceTokenPoll]> = [
			[json({ access_token: "tok", token_type: "Bearer" }), { kind: "token", token: "tok" }],
			[json({ error: "authorization_pending" }, 400), { kind: "pending" }],
			[json({ error: "slow_down" }, 400), { kind: "slow_down" }],
			[json({ error: "access_denied" }, 400), { kind: "denied" }],
			[json({ error: "expired_token" }, 400), { kind: "expired" }],
		];
		for (const [response, expected] of outcomes) {
			const api = createWardenApi({
				baseUrl: "https://api.test",
				fetch: fakeFetch({ "POST /api/auth/device/token": () => response }),
			});
			expect(await api.deviceToken("dc")).toEqual({ success: true, data: expected });
		}
	});

	test("authenticated calls send the bearer token; 401 is unauthorized", async () => {
		const calls: Call[] = [];
		const me: Me = {
			user: { id: "u1", email: "a@b.test" },
			organization: { id: "o1", name: "Acme", slug: "acme" },
			remote: { state: "connected", active: 0 },
		};
		const api = createWardenApi({
			baseUrl: "https://api.test",
			token: "tok",
			fetch: fakeFetch({ "GET /v1/me": () => json(me) }, calls),
		});
		expect(await api.me()).toEqual({ success: true, data: me });
		expect(calls[0]?.headers.authorization).toBe("Bearer tok");

		const denied = createWardenApi({
			baseUrl: "https://api.test",
			token: "bad",
			fetch: fakeFetch({
				"GET /v1/me": () => json({ success: false, error: "no session", code: "UNAUTHORIZED" }, 401),
			}),
		});
		const r = await denied.me();
		expect(r.success).toBe(false);
		if (!r.success) expect(r.error.kind).toBe("unauthorized");
	});

	test("devices: create, get, stop", async () => {
		const device: RemoteDevice = {
			id: "d1",
			platform: "ios",
			status: "starting",
			idleTimeoutS: 300,
			startedAt: "2026-10-28T00:00:00Z",
		};
		const calls: Call[] = [];
		const api = createWardenApi({
			baseUrl: "https://api.test",
			token: "tok",
			fetch: fakeFetch(
				{
					"POST /v1/devices": () => json(device, 202),
					"GET /v1/devices/d1": () => json({ ...device, status: "ready" }),
					"DELETE /v1/devices/d1": () => json({ stopped: true }),
				},
				calls
			),
		});
		expect(await api.createDevice({ platform: "ios", idleTimeoutS: 300 })).toEqual({ success: true, data: device });
		expect(calls[0]?.body).toEqual({ platform: "ios", idleTimeoutS: 300 });
		const got = await api.getDevice("d1");
		expect(got.success && got.data.status).toBe("ready");
		expect(await api.stopDevice("d1")).toEqual({ success: true, data: { stopped: true } });
	});

	test("errors carry the server code; network failures are network errors", async () => {
		const api = createWardenApi({
			baseUrl: "https://api.test",
			token: "tok",
			fetch: fakeFetch({
				"POST /v1/devices": () => json({ success: false, error: "quota reached", code: "QUOTA_EXCEEDED" }, 429),
			}),
		});
		expect(await api.createDevice({ platform: "android" })).toEqual({
			success: false,
			error: { kind: "http", status: 429, code: "QUOTA_EXCEEDED", message: "quota reached" },
		});

		const offline = createWardenApi({
			baseUrl: "https://api.test",
			fetch: async () => {
				throw new TypeError("fetch failed");
			},
		});
		expect(await offline.me()).toEqual({ success: false, error: { kind: "network", message: "fetch failed" } });
	});

	test("organizations: list and set active", async () => {
		const calls: Call[] = [];
		const api = createWardenApi({
			baseUrl: "https://api.test",
			token: "tok",
			fetch: fakeFetch(
				{
					"GET /api/auth/organization/list": () => json([{ id: "o1", name: "Acme", slug: "acme", extra: 1 }]),
					"POST /api/auth/organization/set-active": () => json({ id: "o1" }),
				},
				calls
			),
		});
		expect(await api.listOrganizations()).toEqual({ success: true, data: [{ id: "o1", name: "Acme", slug: "acme" }] });
		expect((await api.setActiveOrganization("o1")).success).toBe(true);
		expect(calls[1]?.body).toEqual({ organizationId: "o1" });
	});

	test("organizations: check a slug and create one", async () => {
		const calls: Call[] = [];
		const api = createWardenApi({
			baseUrl: "https://api.test",
			token: "tok",
			fetch: fakeFetch(
				{
					"POST /api/auth/organization/check-slug": (body) =>
						body?.slug === "taken"
							? json({ code: "ORGANIZATION_SLUG_ALREADY_TAKEN", message: "Slug is taken" }, 400)
							: body?.slug === "boom"
								? json({ message: "nope" }, 500)
								: json({ status: true }),
					"POST /api/auth/organization/create": () =>
						json({ id: "o9", name: "Acme Mobile", slug: "acme-mobile", members: [] }),
				},
				calls
			),
		});
		expect(await api.checkOrganizationSlug("acme")).toEqual({ success: true, data: "available" });
		expect(await api.checkOrganizationSlug("taken")).toEqual({ success: true, data: "taken" });
		expect((await api.checkOrganizationSlug("boom")).success).toBe(false);
		expect(await api.createOrganization({ name: "Acme Mobile", slug: "acme-mobile" })).toEqual({
			success: true,
			data: { id: "o9", name: "Acme Mobile", slug: "acme-mobile" },
		});
		expect(calls.at(-1)?.body).toEqual({ name: "Acme Mobile", slug: "acme-mobile" });
	});

	test("viewer token: scope and ttl in the body, 404 and bad bodies are errors", async () => {
		const calls: Call[] = [];
		const api = createWardenApi({
			baseUrl: "https://api.test",
			token: "tok",
			fetch: fakeFetch(
				{
					"POST /v1/devices/d1/viewer-token": () => json({ token: "wvt_abc", expiresAt: "2026-10-29T00:10:00.000Z" }),
					"POST /v1/devices/gone/viewer-token": () => json({ success: false, error: "no such device" }, 404),
					"POST /v1/devices/odd/viewer-token": () => json({ token: 5 }),
				},
				calls
			),
		});
		expect(await api.viewerToken("d1", "view")).toEqual({
			success: true,
			data: { token: "wvt_abc", expiresAt: "2026-10-29T00:10:00.000Z" },
		});
		await api.viewerToken("d1", "drive", 1800);
		expect(calls[0]?.body).toEqual({ scope: "view" });
		expect(calls[1]?.body).toEqual({ scope: "drive", ttlS: 1800 });
		expect(calls[0]?.headers.authorization).toBe("Bearer tok");
		expect(await api.viewerToken("gone", "view")).toEqual({
			success: false,
			error: { kind: "not_found", message: "no such device" },
		});
		const odd = await api.viewerToken("odd", "view");
		expect(!odd.success && odd.error.kind).toBe("invalid_response");
	});
});

describe("warden api client: odd servers", () => {
	const answering = (reply: () => Response, calls: Call[] = []) =>
		createWardenApi({
			baseUrl: "https://api.test",
			token: "tok",
			fetch: async (input, init) => {
				const headers = Object.fromEntries(new Headers(init?.headers).entries());
				calls.push({ method: init?.method ?? "GET", url: input, headers });
				return reply();
			},
		});
	const errorOf = async (r: Promise<{ success: true } | { success: false; error: unknown }>) => {
		const done = await r;
		return done.success ? "ok" : done.error;
	};

	test("a call with no answer to read takes an empty or a non-JSON 2xx", async () => {
		for (const reply of [() => new Response(null, { status: 204 }), () => new Response(""), () => new Response("OK")]) {
			expect(await answering(reply).signOut()).toEqual({ success: true, data: undefined });
		}
	});

	test("an empty or non-JSON 2xx where an answer is due names the request", async () => {
		for (const reply of [() => new Response(""), () => new Response("<html>")]) {
			expect(await errorOf(answering(reply).getDevice("d 1"))).toEqual({
				kind: "invalid_response",
				message: "unexpected response from GET /v1/devices/d%201",
			});
			expect(await errorOf(answering(reply).listLedger({ limit: 5 }))).toEqual({
				kind: "invalid_response",
				message: "unexpected response from GET /v1/billing/ledger?limit=5",
			});
		}
	});

	test("an empty or non-JSON error body reads as its status", async () => {
		const plain = { kind: "http", status: 502, message: "HTTP 502" };
		expect(await errorOf(answering(() => new Response("", { status: 502 })).me())).toEqual(plain);
		expect(await errorOf(answering(() => new Response("<html>", { status: 502 })).me())).toEqual(plain);
		expect(await errorOf(answering(() => new Response(null, { status: 502 })).deviceToken("dc"))).toEqual(plain);
	});

	test("ids are encoded once in every path", async () => {
		const calls: Call[] = [];
		const api = answering(() => json({}), calls);
		await api.getDevice("a/b?c%20");
		await api.stopDevice("a/b");
		await api.heartbeatDevice("a/b");
		await api.viewerToken("a/b", "view");
		await api.createDirectTicket("a/b", "m");
		expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
			"GET /v1/devices/a%2Fb%3Fc%2520",
			"DELETE /v1/devices/a%2Fb",
			"POST /v1/devices/a%2Fb/heartbeat",
			"POST /v1/devices/a%2Fb/viewer-token",
			"POST /v1/hosts/a%2Fb/direct-tickets",
		]);
	});

	test("a connection lost while the answer is read, and a base URL that is none, are errors, never a throw", async () => {
		const cut = () =>
			new Response(
				new ReadableStream({
					start: (c) => c.error(new Error("socket closed")),
				})
			);
		expect(await errorOf(answering(cut).me())).toEqual({ kind: "network", message: "socket closed" });
		const nowhere = createWardenApi({ baseUrl: "not a url", token: "tok" });
		expect(await errorOf(nowhere.me())).toMatchObject({ kind: "network" });
	});
});

describe("warden cloud billing", () => {
	const authed = (routes: Record<string, () => Response>, calls: Call[] = []) =>
		createWardenApi({ baseUrl: "https://api.test", token: "tok", fetch: fakeFetch(routes, calls) });
	const device = { id: "d1", platform: "ios", status: "ready", idleTimeoutS: 300, startedAt: "2026-10-30T00:00:00Z" };

	test("registerMachine posts the hash and takes a 204", async () => {
		const calls: Call[] = [];
		const api = authed({ "POST /v1/machines": () => new Response(null, { status: 204 }) }, calls);
		expect(await api.registerMachine("a".repeat(64))).toEqual({ success: true, data: undefined });
		expect(calls[0]?.body).toEqual({ hash: "a".repeat(64) });
	});

	test("createDevice sends X-Warden-Machine only when given a hash", async () => {
		const calls: Call[] = [];
		const api = authed({ "POST /v1/devices": () => json(device, 202) }, calls);
		await api.createDevice({ platform: "ios" }, { machine: "b".repeat(64) });
		await api.createDevice({ platform: "ios" });
		expect(calls[0]?.headers["x-warden-machine"]).toBe("b".repeat(64));
		expect(calls[1]?.headers["x-warden-machine"]).toBeUndefined();
	});

	test("X-Warden-Organization rides on every authed call when an organization is set", async () => {
		const calls: Call[] = [];
		const routes = { "GET /v1/billing": () => json({}), "POST /v1/devices": () => json(device, 202) };
		const withOrg = createWardenApi({
			baseUrl: "https://api.test",
			token: "tok",
			organization: "org-1",
			fetch: fakeFetch(routes, calls),
		});
		await withOrg.getBilling();
		await withOrg.createDevice({ platform: "ios" });
		await authed(routes, calls).getBilling();
		expect(calls.map((c) => c.headers["x-warden-organization"] ?? "none")).toEqual(["org-1", "org-1", "none"]);
	});

	test("no X-Warden-Organization without a token (login endpoints)", async () => {
		const calls: Call[] = [];
		const anon = createWardenApi({
			baseUrl: "https://api.test",
			organization: "org-1",
			fetch: fakeFetch({ "POST /api/auth/device/code": () => json({}) }, calls),
		});
		await anon.deviceCode();
		expect(calls[0]?.headers["x-warden-organization"]).toBeUndefined();
	});

	test("402 CREDITS_EXHAUSTED keeps the billing url", async () => {
		const api = authed({
			"POST /v1/devices": () =>
				json(
					{
						success: false,
						code: "CREDITS_EXHAUSTED",
						error: "out of credits",
						billingUrl: "https://app.warden.co.nz/billing",
					},
					402
				),
		});
		expect(await api.createDevice({ platform: "ios" })).toEqual({
			success: false,
			error: {
				kind: "payment_required",
				code: "CREDITS_EXHAUSTED",
				message: "out of credits",
				billingUrl: "https://app.warden.co.nz/billing",
			},
		});
	});

	test("403 MACHINE_REQUIRED_FOR_TRIAL is a forbidden error with its code", async () => {
		const api = authed({
			"POST /v1/devices": () =>
				json({ success: false, code: "MACHINE_REQUIRED_FOR_TRIAL", error: "trial needs a machine" }, 403),
		});
		const r = await api.createDevice({ platform: "ios" });
		expect(r).toEqual({
			success: false,
			error: { kind: "forbidden", code: "MACHINE_REQUIRED_FOR_TRIAL", message: "trial needs a machine" },
		});
	});

	test("devices carry stopReason and billing; unknown stop reasons are dropped", async () => {
		const api = authed({
			"GET /v1/devices/d1": () =>
				json({
					...device,
					status: "stopped",
					stopReason: "credits_exhausted",
					billing: { balanceUsd: 0, lowBalance: true },
				}),
			"GET /v1/devices/d2": () => json({ ...device, id: "d2", stopReason: "meteor", billing: { balanceUsd: "x" } }),
		});
		const r = await api.getDevice("d1");
		expect(r.success && r.data).toMatchObject({
			stopReason: "credits_exhausted",
			billing: { balanceUsd: 0, lowBalance: true },
		});
		const other = await api.getDevice("d2");
		expect(other.success && other.data.stopReason).toBeUndefined();
		expect(other.success && other.data.billing).toBeUndefined();
	});

	test("getBilling parses the account summary", async () => {
		const body: Billing = {
			balanceUsd: 1.5,
			ratePerMinuteUsd: 0.2,
			estMinutesLeft: 7.5,
			lowBalance: false,
			trial: { state: "active", amountUsd: 2 },
			billingUrl: "https://app.warden.co.nz/billing",
		};
		const api = authed({ "GET /v1/billing": () => json(body) });
		expect(await api.getBilling()).toEqual({ success: true, data: body });
		const bad = authed({ "GET /v1/billing": () => json({ ...body, trial: { state: "maybe", amountUsd: 2 } }) });
		expect(await bad.getBilling()).toMatchObject({ success: false, error: { kind: "invalid_response" } });
	});

	test("createTopup posts the amount and returns the checkout url; members get BILLING_ROLE", async () => {
		const calls: Call[] = [];
		const api = authed(
			{ "POST /v1/billing/topups": () => json({ checkoutUrl: "https://checkout.stripe.com/c/pay/cs_1" }) },
			calls
		);
		expect(await api.createTopup(20)).toEqual({
			success: true,
			data: { checkoutUrl: "https://checkout.stripe.com/c/pay/cs_1" },
		});
		expect(calls[0]?.body).toEqual({ amountUsd: 20 });
		const member = authed({
			"POST /v1/billing/topups": () => json({ success: false, code: "BILLING_ROLE", error: "owners only" }, 403),
		});
		expect(await member.createTopup(20)).toMatchObject({ success: false, error: { code: "BILLING_ROLE" } });
	});

	test("listLedger reads entries (micro-USD or USD) and asks for a limit", async () => {
		const calls: Call[] = [];
		const api = authed(
			{
				"GET /v1/billing/ledger": () =>
					json({
						entries: [
							{ id: "l2", kind: "usage", amountMicrousd: -400000, createdAt: "2026-10-30T01:00:00Z" },
							{ id: "l1", kind: "grant", amountUsd: 2, createdAt: "2026-10-30T00:00:00Z" },
							{ id: "l0", kind: "mystery", amountUsd: 1, createdAt: "2026-10-29T00:00:00Z" },
						],
						nextBefore: "2026-10-29T00:00:00Z",
					}),
			},
			calls
		);
		const r = await api.listLedger({ limit: 5 });
		expect(r).toEqual({
			success: true,
			data: {
				entries: [
					{ id: "l2", kind: "usage", amountUsd: -0.4, createdAt: "2026-10-30T01:00:00Z" },
					{ id: "l1", kind: "grant", amountUsd: 2, createdAt: "2026-10-30T00:00:00Z" },
					{ id: "l0", kind: "other", amountUsd: 1, createdAt: "2026-10-29T00:00:00Z" },
				],
				nextBefore: "2026-10-29T00:00:00Z",
			},
		});
		expect(calls[0]?.url).toBe("https://api.test/v1/billing/ledger?limit=5");
	});

	test("listLedger asks for the next page with the `nextBefore` of the last one", async () => {
		const calls: Call[] = [];
		const api = authed({ "GET /v1/billing/ledger": () => json({ entries: [] }) }, calls);
		expect(await api.listLedger({ limit: 5, before: "2026-10-29T00:00:00.000Z" })).toEqual({
			success: true,
			data: { entries: [] },
		});
		await api.listLedger();
		const asked = new URL(calls[0]?.url ?? "").searchParams;
		expect(Object.fromEntries(asked)).toEqual({ limit: "5", before: "2026-10-29T00:00:00.000Z" });
		expect(calls[1]?.url).toBe("https://api.test/v1/billing/ledger");
	});

	test("me.remote carries balanceUsd when the server sends it", async () => {
		const api = authed({
			"GET /v1/me": () =>
				json({
					user: { id: "u", email: "e@x.test" },
					organization: null,
					remote: { state: "connected", active: 0, balanceUsd: 3.25 },
				}),
		});
		const r = await api.me();
		expect(r.success && r.data.remote).toEqual({ state: "connected", active: 0, balanceUsd: 3.25 });
	});
});

describe("warden cloud rtc", () => {
	const authed = (routes: Record<string, () => Response>, calls: Call[] = []) =>
		createWardenApi({ baseUrl: "https://api.test", token: "tok", fetch: fakeFetch(routes, calls) });
	const answer = {
		iceServers: [
			{ urls: ["stun:stun.cloudflare.com:3478"] },
			{ urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "u64", credential: "c64" },
		],
		expiresAt: "2026-12-03T00:10:00.000Z",
	};

	test("iceServers posts /v1/rtc/ice with the ttl and returns the servers and their expiry", async () => {
		const calls: Call[] = [];
		const api = authed({ "POST /v1/rtc/ice": () => Response.json(answer) }, calls);
		expect(await api.iceServers(600)).toEqual({ success: true, data: answer });
		expect(calls[0]?.body).toEqual({ ttlS: 600 });
		expect(calls[0]?.headers.authorization).toBe("Bearer tok");
	});

	test("a 503 is an error with its code; a malformed answer is invalid_response", async () => {
		const down = authed({
			"POST /v1/rtc/ice": () =>
				Response.json({ success: false, error: "no TURN key", code: "RTC_UNAVAILABLE" }, { status: 503 }),
		});
		const r = await down.iceServers();
		expect(r.success).toBe(false);
		expect(!r.success && r.error.message).toContain("no TURN key");
		const odd = authed({ "POST /v1/rtc/ice": () => Response.json({ iceServers: [{ urls: 3 }], expiresAt: "x" }) });
		const bad = await odd.iceServers();
		expect(!bad.success && bad.error.kind).toBe("invalid_response");
	});
});

describe("warden cloud runners (GET /v1/hosts)", () => {
	const authed = (routes: Record<string, () => Response>) =>
		createWardenApi({ baseUrl: "https://api.test", token: "tok", fetch: fakeFetch(routes) });
	const stat = {
		enforced: true,
		host: { totalMemGb: 32, perfCores: 8, effCores: 4 },
		budget: { memMb: 20000, cpu: 4.8, maxUnits: null },
		usage: { memMb: 4000, units: 1, ios: { booted: 1 }, android: { booted: 0 } },
		pressure: "normal",
		blocked: { ios: null, android: "ram-budget" },
		queue: { depth: 0, byReason: {} },
		measured: { memUsedPct: 41.5, cpuUsedPct: 12 },
		activeOwners: 1,
	};
	const policy = { maxDevices: 4, maxMemPct: null, maxCpuPct: null, exclusive: false };

	test("every status, the relay URL, the last stat, the policy and the version", async () => {
		const api = authed({
			"GET /v1/hosts": () =>
				Response.json([
					{
						id: "h1",
						name: "mini",
						status: "online",
						capacity: stat,
						policy,
						version: "1.2.3",
						lastSeenAt: "2026-12-20T00:00:00.000Z",
						relayUrl: "wss://relay.test",
					},
					{ id: "h2", name: "studio", status: "paused", policy, version: null, relayUrl: "wss://relay.test" },
					{ id: "h3", name: "new", status: "pending", policy, version: null, relayUrl: "wss://relay.test" },
				]),
		});
		const r = await api.listHosts();
		expect(r.success).toBe(true);
		if (!r.success) return;
		expect(r.data.map((h) => h.status)).toEqual(["online", "paused", "pending"]);
		expect(r.data[0]).toMatchObject({ relayUrl: "wss://relay.test", version: "1.2.3", policy, capacity: stat });
		expect(r.data[1]?.capacity).toBeUndefined();
		expect(r.data[1]?.version).toBeUndefined();
	});

	test("a runner's OS; null or absent = not known", async () => {
		const row = { status: "online", relayUrl: "wss://relay.test" };
		const api = authed({
			"GET /v1/hosts": () =>
				Response.json([
					{ ...row, id: "h1", name: "a", os: "linux" },
					{ ...row, id: "h2", name: "b", os: null },
					{ ...row, id: "h3", name: "c" },
				]),
		});
		const r = await api.listHosts();
		expect(r.success && r.data.map((h) => h.os)).toEqual(["linux", undefined, undefined]);
	});

	test("a Tailscale-only runner is marked; any other network value is not", async () => {
		const row = { status: "online", relayUrl: "wss://relay.test" };
		const api = authed({
			"GET /v1/hosts": () =>
				Response.json([
					{ ...row, id: "h1", name: "a", network: "tailnet" },
					{ ...row, id: "h2", name: "b", network: "any" },
					{ ...row, id: "h3", name: "c" },
				]),
		});
		const r = await api.listHosts();
		expect(r.success && r.data.map((h) => h.network)).toEqual(["tailnet", undefined, undefined]);
	});

	test("whether a runner can be dialled over Tailscale; an unknown value or none is left out, the runner kept", async () => {
		const row = { name: "a", status: "online", relayUrl: "wss://relay.test", network: "tailnet" };
		const states = ["ready", "update_required", "no_address", "later", 7, undefined];
		const api = authed({
			"GET /v1/hosts": () => Response.json(states.map((direct, i) => ({ ...row, id: `h${i}`, direct }))),
		});
		const r = await api.listHosts();
		expect(r.success && r.data.map((h) => h.direct)).toEqual([
			"ready",
			"update_required",
			"no_address",
			undefined,
			undefined,
			undefined,
		]);
	});

	test("a direct ticket is asked for with this machine's id; an answer without one is an error", async () => {
		const calls: Call[] = [];
		const answers = [
			{ ticket: "wdt_x", expiresAt: "2026-12-26T00:05:00.000Z", directUrl: "ws://100.64.0.1:47600" },
			{ ticket: "wdt_x", expiresAt: "soon", directUrl: "ws://100.64.0.1:47600" },
			{},
		];
		const api = createWardenApi({
			baseUrl: "https://api.test",
			token: "tok",
			fetch: fakeFetch({ "POST /v1/hosts/h1/direct-tickets": () => json(answers.shift()) }, calls),
		});
		expect(await api.createDirectTicket("h1", "m-1")).toEqual({
			success: true,
			data: { ticket: "wdt_x", expiresAt: Date.UTC(2026, 11, 26, 0, 5), directUrl: "ws://100.64.0.1:47600" },
		});
		expect(calls[0]?.headers).toMatchObject({ "x-warden-machine": "m-1", authorization: "Bearer tok" });
		expect(await api.createDirectTicket("h1", "m-1")).toMatchObject({ error: { kind: "invalid_response" } });
		expect(await api.createDirectTicket("h1", "m-1")).toMatchObject({ error: { kind: "invalid_response" } });
	});

	test("a malformed stat is no stat, not a failed list; an unknown status drops only that runner", async () => {
		const api = authed({
			"GET /v1/hosts": () =>
				Response.json([
					{ id: "h1", name: "mini", status: "online", capacity: { enforced: "yes" }, relayUrl: "wss://relay.test" },
					{ id: "h2", name: "gone", status: "revoked", relayUrl: "wss://relay.test" },
				]),
		});
		const r = await api.listHosts();
		expect(r.success && r.data.map((h) => [h.id, h.capacity])).toEqual([["h1", undefined]]);
	});
});

describe("Warden Macs", () => {
	const host: RelayHost = {
		id: "h1",
		name: "warden-mac-1",
		status: "pending",
		provider: "managed",
		managed: { instanceId: "i1", state: "creating" },
	};
	const api = (routes: Record<string, () => Response>) =>
		createWardenApi({ baseUrl: "https://api.test", token: "t", fetch: fakeFetch(routes) });
	const acquire = (body: unknown, status: number, headers: Record<string, string> = {}) =>
		api({
			"POST /v1/runners/acquire": () => new Response(JSON.stringify(body), { status, headers }),
		}).acquireMac();

	test("the host and its instance, on 200 and 202 alike", async () => {
		for (const status of [200, 202]) {
			expect(await acquire({ host, instance: { id: "i1", state: "creating", readyEtaS: 90 } }, status)).toEqual({
				success: true,
				data: { full: false, host, instance: { id: "i1", state: "creating", readyEtaS: 90 } },
			});
		}
	});

	test("429 POOL_AT_MAX that names a host is an answer: the Mac to queue on", async () => {
		const r = await acquire(
			{ success: false, code: "POOL_AT_MAX", error: "busy", host, instance: { id: "i1", state: "online" } },
			429
		);
		expect(r).toEqual({ success: true, data: { full: true, host, instance: { id: "i1", state: "online" } } });
	});

	test("any other refusal is an error with its code; a 403 keeps its billing link", async () => {
		const http = (status: number, code: string) => ({ kind: "http" as const, status, code, message: "no" });
		for (const [status, code] of [
			[409, "POOL_DISABLED"],
			[429, "POOL_AT_MAX"],
			[429, "rate_limited"],
			[503, "MACS_UNAVAILABLE"],
		] as const) {
			expect(await acquire({ success: false, code, error: "no" }, status)).toEqual({
				success: false,
				error: http(status, code),
			});
		}
		const billingUrl = "https://app.test/billing";
		expect(await acquire({ success: false, code: "BILLING_SUSPENDED", error: "no", billingUrl }, 403)).toEqual({
			success: false,
			error: { kind: "forbidden", code: "BILLING_SUSPENDED", message: "no", billingUrl },
		});
	});

	test("asks for an iOS Mac as this machine and organization, and reads a host by its escaped id", async () => {
		const calls: Call[] = [];
		const signedIn = createWardenApi({
			baseUrl: "https://api.test/",
			token: "tok",
			organization: "acme",
			fetch: fakeFetch({}, calls),
		});
		await signedIn.acquireMac({ machine: "m-1" });
		await signedIn.acquireMac();
		await signedIn.getHost("h/1");
		const auth = { authorization: "Bearer tok", "x-warden-organization": "acme", accept: "application/json" };
		const post = { method: "POST", url: "https://api.test/v1/runners/acquire", body: { platform: "ios" } };
		expect(calls).toEqual([
			{ ...post, headers: { ...auth, "content-type": "application/json", "x-warden-machine": "m-1" } },
			{ ...post, headers: { ...auth, "content-type": "application/json" } },
			{ method: "GET", url: "https://api.test/v1/hosts/h%2F1", headers: auth, body: undefined },
		]);
	});

	test("a reply without a host or an instance is not an answer", async () => {
		for (const body of [{ host }, { instance: { id: "i1", state: "online" } }, "soon"]) {
			const r = await acquire(body, 200);
			expect(r.success ? "" : r.error.kind).toBe("invalid_response");
		}
	});

	test("GET /v1/hosts/:id: why a start was given up; what a newer server says reads as unknown", async () => {
		const read = async (row: unknown) => {
			const r = await api({ "GET /v1/hosts/h1": () => Response.json(row) }).getHost("h1");
			return r.success ? r.data : r.error;
		};
		const failed = { instanceId: "i1", state: "failed", failure: { reason: "error", message: "no disk" } };
		expect(await read({ ...host, managed: failed })).toMatchObject({ provider: "managed", managed: failed });
		const quiet = { instanceId: "i1", state: "failed", failure: { reason: "boot_timeout", message: null } };
		expect(await read({ ...host, managed: quiet })).toMatchObject({ managed: quiet });
		const newer = { instanceId: "i1", state: "hibernating", failure: { reason: "meteor", message: 4 } };
		expect(await read({ ...host, managed: newer })).toMatchObject({
			managed: { instanceId: "i1", state: "unknown", failure: { reason: "error", message: null } },
		});
		expect(await read({ ...host, provider: "other", managed: undefined })).toMatchObject({ provider: "unknown" });
		const own = await read({ id: "h1", name: "mini", status: "online", provider: "self_hosted" });
		expect(own).toEqual({ id: "h1", name: "mini", status: "online" });
	});

	test("billing carries the price of a Mac minute, when the server has one", async () => {
		const billing = {
			balanceUsd: 1,
			ratePerMinuteUsd: 0.2,
			estMinutesLeft: 5,
			lowBalance: false,
			trial: { state: "none", amountUsd: 0 },
			billingUrl: "https://app.test/billing",
		};
		const read = async (body: unknown) => {
			const r = await api({ "GET /v1/billing": () => Response.json(body) }).getBilling();
			return r.success ? r.data.macRatePerMinuteUsd : r.error;
		};
		expect(await read({ ...billing, macRatePerMinuteUsd: 0.1 })).toBe(0.1);
		expect(await read(billing)).toBeUndefined();
	});
});
