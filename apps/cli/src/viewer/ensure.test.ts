import { afterEach, describe, expect, test } from "bun:test";
import { type TestContext, testContext } from "../testing";
import { ensureViewer } from "./ensure";

let ctx: TestContext | undefined;
afterEach(() => {
	ctx?.cleanup();
	ctx = undefined;
});

describe("ensureViewer", () => {
	test("WARDEN_VIEWER_PATH wins and nothing is downloaded", async () => {
		ctx = testContext([]);
		ctx.env.WARDEN_VIEWER_PATH = "/dev/viewer";
		const r = await ensureViewer(ctx, { fetch: () => Promise.reject(new Error("no network")) });
		expect(r).toEqual({ success: true, data: "/dev/viewer" });
	});

	test("no copy and a failed download is an error (the caller shows the browser page)", async () => {
		ctx = testContext([]);
		ctx.os = "darwin";
		const r = await ensureViewer(ctx, {
			version: "0.0.1",
			fetch: async () => new Response("not found", { status: 404 }),
		});
		expect(r.success).toBe(false);
	});

	test("an OS without a viewer build is an error", async () => {
		ctx = testContext([]);
		ctx.os = "linux";
		const r = await ensureViewer(ctx, { version: "0.0.1", fetch: async () => new Response("", { status: 404 }) });
		expect(r.success).toBe(false);
	});
});
