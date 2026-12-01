import { afterEach, describe, expect, test } from "bun:test";
import type { HostDeviceResource } from "@delacour/warden-core/types";
import { type TestContext, testContext } from "../testing";
import { viewCommand } from "./view";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

function context(argv: string[]): TestContext {
	const ctx = testContext(argv);
	ctxs.push(ctx);
	ctx.env.WARDEN_SESSION_ID = "me";
	return ctx;
}

const HOST_DEVICE: HostDeviceResource = {
	kind: "host-device",
	host: "mac",
	remoteLeaseId: "R1",
	platform: "ios",
	id: "UDID-1",
	name: "iPhone 16",
};

describe("warden view", () => {
	test("no host lease anywhere: exit 1 with how to claim one", async () => {
		const ctx = context([]);
		expect(await viewCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("warden claim ios|android --host <name>");
	});

	test("an id that is not a host lease: exit 1 naming it", async () => {
		const ctx = context(["L-nope"]);
		expect(await viewCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("L-nope is not a host lease");
	});

	test("another terminal's host lease: exit 1 listing it with warden view <leaseId>", async () => {
		const ctx = context([]);
		const lease = ctx.db.insertLease(
			{ resource: HOST_DEVICE, owner: { kind: "agent", sessionId: "other", cwd: ctx.cwd }, ttlMs: 60_000 },
			ctx.now()
		);
		expect(await viewCommand.run(ctx)).toBe(1);
		const err = ctx.stderr.join("\n");
		expect(err).toContain(lease.id);
		expect(err).toContain("warden view <leaseId>");
	});
});
