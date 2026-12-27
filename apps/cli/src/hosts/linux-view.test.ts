import { afterEach, expect, test } from "bun:test";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { createViewCommand } from "../commands/view";
import { locateStreamPublisher } from "../stream/publisher";
import { type TestContext, testContext } from "../testing";

/** A Linux host has no `warden-stream`, so its `__device-stream` refuses: the view must fall back to screenshots. */

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

test("a Linux host falls back to screenshots with one line, and the fallback does not end the lease", async () => {
	const ctx = testContext(["--keep"]);
	ctxs.push(ctx);
	ctx.env.WARDEN_SESSION_ID = "me";
	putHost(ctx.db, { name: "tux", ssh: { hostname: "tux.tail" }, addedAt: 1 });
	const lease = ctx.db.insertLease(
		{
			resource: {
				kind: "host-device",
				host: "tux",
				remoteLeaseId: "R1",
				platform: "android",
				id: "emulator-5554",
				name: "Pixel 8",
			},
			owner: { kind: "agent", sessionId: "me", cwd: ctx.cwd },
			ttlMs: 60_000,
		},
		ctx.now()
	);
	const missing = locateStreamPublisher({
		env: {},
		helper: () => undefined,
		exists: () => false,
		platform: "linux",
		arch: "x64",
	});
	const reason = missing.success ? "" : missing.error.message;
	expect(reason).toBe("live video is not available on a Linux host yet");
	const leasedWhenShown: boolean[] = [];
	const released: string[] = [];
	const command = createViewCommand({
		config: async () => undefined,
		release: async (_ctx, held) => {
			released.push(held.id);
			return "";
		},
		page: async (c, held) => {
			leasedWhenShown.push(c.store().getLease(held.id) !== undefined);
			return 0;
		},
		live: {
			ensure: async () => ({ success: true, data: { path: "/viewer", fresh: false } }),
			self: () => ["warden"],
			run: async () => ({ kind: "fallback", reason, phases: {} }),
		},
	});

	expect(await command.run(ctx)).toBe(0);
	expect(leasedWhenShown).toEqual([true]);
	expect(released).toEqual([]);
	expect(ctx.db.getLease(lease.id)).toBeDefined();
	const fallback = ctx.stderr.filter((line) => line.includes("showing screenshots instead"));
	expect(fallback).toHaveLength(1);
	expect(fallback[0]).toContain("live video is not available on a Linux host yet");
});
