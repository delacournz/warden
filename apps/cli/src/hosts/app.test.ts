import { afterEach, describe, expect, test } from "bun:test";
import type { Lease } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { type TestContext, testContext } from "../testing";
import { ensureOnHost, hostLeaseFor } from "./app";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

function setup(platform: "ios" | "android" = "ios"): { ctx: TestContext; lease: Lease } {
	const ctx = testContext([]);
	ctxs.push(ctx);
	ctx.env.WARDEN_SESSION_ID = "me";
	const lease = ctx.db.insertLease(
		{
			resource: { kind: "host-device", host: "mac", remoteLeaseId: "R1", platform, id: "U1", name: "iphone" },
			owner: { kind: "agent", sessionId: "me", cwd: ctx.cwd },
			ttlMs: 60_000,
		},
		ctx.now()
	);
	return { ctx, lease };
}

describe("hostLeaseFor", () => {
	test("--lease or --udid naming one of the caller's host leases; anything else is not a host target", () => {
		const { ctx, lease } = setup();
		const owner = { kind: "agent", sessionId: "me", cwd: ctx.cwd } as const;
		expect(hostLeaseFor(ctx, owner, { lease: lease.id })?.id).toBe(lease.id);
		expect(hostLeaseFor(ctx, owner, { udid: "U1" })?.id).toBe(lease.id);
		expect(hostLeaseFor(ctx, owner, { udid: "OTHER" })).toBeUndefined();
		expect(hostLeaseFor(ctx, { kind: "agent", sessionId: "x", cwd: "/" }, { udid: "U1" })).toBeUndefined();
	});
});

describe("ensureOnHost", () => {
	test("resolves the build here (no install), then installs it on the host's device", async () => {
		const { ctx, lease } = setup();
		const hl = hostLeaseFor(ctx, { kind: "agent", sessionId: "me", cwd: ctx.cwd }, { lease: lease.id });
		if (!hl) throw new Error("no lease");
		const r = await ensureOnHost(ctx, hl, {
			resolve: async () => ({
				success: true,
				data: { appPath: "/c/Example.app", hash: "h1", source: "cache", installed: false },
			}),
			install: async (_c, l, path) => {
				expect([l.resource.host, path]).toEqual(["mac", "/c/Example.app"]);
				return { success: true, data: "/h/uploads/x/Example.app" };
			},
		});
		expect(r).toEqual({
			success: true,
			data: {
				appPath: "/c/Example.app",
				hash: "h1",
				source: "cache",
				installed: true,
				host: "mac",
				hostPath: "/h/uploads/x/Example.app",
			},
		});
	});

	test("a cache with no build for it (appPath empty) is an error, not an install of nothing", async () => {
		const { ctx, lease } = setup();
		const hl = hostLeaseFor(ctx, { kind: "agent", sessionId: "me", cwd: ctx.cwd }, { lease: lease.id });
		if (!hl) throw new Error("no lease");
		const r = await ensureOnHost(ctx, hl, {
			resolve: async () => ({ success: true, data: { appPath: "", hash: "h1", source: "cache", installed: false } }),
			install: async () => ({ success: true, data: "x" }),
		});
		expect(r.success).toBe(false);
	});
});

describe("ensureOnHost: Android builds for the host's ABI", () => {
	const built = { appPath: "/c/app.apk", hash: "h1", source: "build" as const, installed: false };

	async function run(platform: "ios" | "android", arch: Result<string | undefined>) {
		const { ctx, lease } = setup(platform);
		ctx.env.WARDEN_ANDROID_ABI = undefined;
		const hl = hostLeaseFor(ctx, { kind: "agent", sessionId: "me", cwd: ctx.cwd }, { lease: lease.id });
		if (!hl) throw new Error("no lease");
		const asked: string[] = [];
		const seen: Array<string | undefined> = [];
		const r = await ensureOnHost(ctx, hl, {
			arch: async (_c, host) => {
				asked.push(host);
				return arch;
			},
			resolve: async (c) => {
				seen.push(c.env.WARDEN_ANDROID_ABI);
				return ok(built);
			},
			install: async () => ok("/h/uploads/x/app.apk"),
		});
		return { r, asked, seen, ctx };
	}

	test("an arm64 host (Apple silicon) sets WARDEN_ANDROID_ABI=arm64-v8a on the resolve's env", async () => {
		const { r, asked, seen, ctx } = await run("android", ok("arm64"));
		expect(r.success).toBe(true);
		expect(asked).toEqual(["mac"]);
		expect(seen).toEqual(["arm64-v8a"]);
		expect(ctx.env.WARDEN_ANDROID_ABI).toBeUndefined();
	});

	test("an x64 host sets x86_64", async () => {
		expect((await run("android", ok("x64"))).seen).toEqual(["x86_64"]);
	});

	test("an arch the host does not report, or does not map, leaves the env as it was", async () => {
		expect((await run("android", ok(undefined))).seen).toEqual([undefined]);
		expect((await run("android", ok("ia32"))).seen).toEqual([undefined]);
	});

	test("an unreachable host fails before anything builds", async () => {
		const { r, seen } = await run("android", err("mac: ssh failed"));
		expect(r).toEqual({ success: false, error: "mac: ssh failed" });
		expect(seen).toEqual([]);
	});

	test("iOS never asks the host's arch", async () => {
		const { asked, seen } = await run("ios", ok("arm64"));
		expect(asked).toEqual([]);
		expect(seen).toEqual([undefined]);
	});
});
