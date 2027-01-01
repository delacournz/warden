import { expect, test } from "bun:test";
import { createApiClient } from "./client";

/** `tsc` is the check: each `@ts-expect-error` fails the typecheck once the contract stops refusing that call. */
test("a call the contract does not have is a type error", async () => {
	const api = createApiClient({ baseUrl: "https://api.test", fetch: async () => Response.json({}) });
	const wrong = [
		// @ts-expect-error no such path
		api.GET("/v1/nope"),
		// @ts-expect-error no such method on this path
		api.DELETE("/v1/me"),
		// @ts-expect-error the ledger pages with `before`
		api.GET("/v1/billing/ledger", { params: { query: { cursor: "c" } } }),
		// @ts-expect-error the body lacks `platform`
		api.POST("/v1/devices", { body: { deviceModel: "iPhone 17" } }),
		// @ts-expect-error the header's name is `x-warden-machine`
		api.POST("/v1/devices", { params: { header: { "x-machine": "m" } }, body: { platform: "ios" } }),
	];
	expect(await Promise.all(wrong)).toHaveLength(5);
});
