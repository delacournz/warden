import { afterAll, describe, expect, test } from "bun:test";
import { type ApiFetch, createApiClient } from "./client";

type Call = { url: string; init: RequestInit | undefined; headers: Record<string, string> };

/** A fetch that records what it is given, in the `(url, init)` form, and answers `{}`. */
function recorder(calls: Call[]): ApiFetch {
	return async (url, init) => {
		calls.push({ url, init, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
		return Response.json({});
	};
}

describe("createApiClient", () => {
	test("gives the injected fetch a URL string, the method and the body as JSON text", async () => {
		const calls: Call[] = [];
		const api = createApiClient({ baseUrl: "https://api.test///", fetch: recorder(calls) });
		await api.POST("/v1/billing/topups", { body: { amountUsd: 20 } });
		expect(calls[0]?.url).toBe("https://api.test/v1/billing/topups");
		expect(calls[0]?.init?.method).toBe("POST");
		expect(calls[0]?.init?.body).toBe('{"amountUsd":20}');
		expect(calls[0]?.headers).toEqual({ accept: "application/json", "content-type": "application/json" });
	});

	test("drops only the trailing slashes of the base URL, however long a run of them is", async () => {
		const calls: Call[] = [];
		const run = "/".repeat(500_000);
		const api = createApiClient({ baseUrl: `https://api.test/a${run}b${run}`, fetch: recorder(calls) });
		await api.GET("/v1/me");
		expect(calls[0]?.url === `https://api.test/a${run}b/v1/me`).toBe(true);
	});

	test("a request without a body has no body and no content type", async () => {
		const calls: Call[] = [];
		const api = createApiClient({ baseUrl: "https://api.test", fetch: recorder(calls) });
		await api.GET("/v1/me");
		await api.POST("/v1/hosts/{id}/direct-tickets", { params: { path: { id: "h1" } } });
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			expect(call.init?.body).toBeUndefined();
			expect(call.headers).toEqual({ accept: "application/json" });
		}
	});

	test("the organization is sent only with a token", async () => {
		const calls: Call[] = [];
		const fetch = recorder(calls);
		await createApiClient({ baseUrl: "https://api.test", token: "tok", organization: "acme", fetch }).GET("/v1/me");
		await createApiClient({ baseUrl: "https://api.test", token: "tok", fetch }).GET("/v1/me");
		await createApiClient({ baseUrl: "https://api.test", organization: "acme", fetch }).GET("/v1/me");
		expect(calls.map((c) => [c.headers.authorization ?? "none", c.headers["x-warden-organization"] ?? "none"])).toEqual(
			[
				["Bearer tok", "acme"],
				["Bearer tok", "none"],
				["none", "none"],
			]
		);
	});

	test("path ids are encoded once; an unset header is left out", async () => {
		const calls: Call[] = [];
		const api = createApiClient({ baseUrl: "https://api.test", fetch: recorder(calls) });
		await api.GET("/v1/devices/{id}", { params: { path: { id: "a/b?c%20$&" } } });
		await api.POST("/v1/devices", {
			params: { header: { "x-warden-machine": undefined } },
			body: { platform: "ios" },
		});
		expect(calls[0]?.url).toBe("https://api.test/v1/devices/a%2Fb%3Fc%2520%24%26");
		expect(calls[1]?.headers).not.toHaveProperty("x-warden-machine");
	});

	test("what the fetch throws reaches the caller unchanged, `code` included", async () => {
		const refused = Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
		const api = createApiClient({
			baseUrl: "https://api.test",
			fetch: async () => {
				throw refused;
			},
		});
		expect(await api.GET("/v1/me").catch((e: unknown) => e)).toBe(refused);
	});
});

describe("createApiClient on a real server (loopback)", () => {
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (req) => {
			if (new URL(req.url).pathname === "/v1/me") {
				await Bun.sleep(5_000);
				return Response.json({});
			}
			return Response.json({ got: await req.json(), type: req.headers.get("content-type") });
		},
	});
	afterAll(() => server.stop(true));
	const baseUrl = `http://127.0.0.1:${server.port}`;

	test("uses the global fetch by default", async () => {
		const reply = await createApiClient({ baseUrl }).POST("/v1/machines", { body: { hash: "ab" }, parseAs: "text" });
		expect(JSON.parse(String(reply.data))).toEqual({ got: { hash: "ab" }, type: "application/json" });
	});

	test("a timeout signal ends the request with the same error a plain fetch gives", async () => {
		const plain = await fetch(`${baseUrl}/v1/me`, { signal: AbortSignal.timeout(50) }).catch((e: unknown) => e);
		const started = Date.now();
		const viaClient = await createApiClient({ baseUrl })
			.GET("/v1/me", { signal: AbortSignal.timeout(50) })
			.catch((e: unknown) => e);
		expect(Date.now() - started).toBeLessThan(3_000);
		expect(plain).toBeInstanceOf(Error);
		expect(String(viaClient)).toBe(String(plain));
	});
});
