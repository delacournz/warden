import { afterEach, describe, expect, test } from "bun:test";
import { acquires, macAcquired, relayRefuses, runnerRow, signedInTo } from "../hosts/warden-mac.testing";
import { fakeServer } from "../remote/api.testing";
import { OWNER_ENV } from "../simctl.testing";
import { type TestContext, testContext } from "../testing";
import { resolveUiDevice, UI_LEASE_LABEL } from "./device";

/** `warden ui open --claim` with nothing leased, on a machine that has no iOS simulators. */

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const CLAIMED = JSON.stringify({
	leases: [{ leaseId: "R1", platform: "ios", udid: "U1", name: "warden-iphone-1", action: "boot" }],
});

function setup(os: NodeJS.Platform = "linux", draining: readonly string[] = []) {
	const server = fakeServer();
	const claims: string[][] = [];
	const ctx = testContext([], {
		os,
		fetch: server.fetch,
		sleep: async () => {},
		exec: async (cmd) => {
			if (!cmd.includes("claim")) return { exitCode: 1, stdout: "", stderr: "" };
			claims.push([...cmd]);
			const hostId = cmd[cmd.indexOf("--host-id") + 1] ?? "";
			return draining.includes(hostId) ? relayRefuses() : { exitCode: 0, stdout: CLAIMED, stderr: "" };
		},
	});
	ctx.env = { ...ctx.env, ...OWNER_ENV, ...signedInTo(server) };
	ctxs.push(ctx);
	return { ctx, server, claims };
}

describe("warden ui --claim off macOS", () => {
	test("an iOS simulator comes from a Warden Mac when no runner has one", async () => {
		const { ctx, server, claims } = setup();
		server.acquire = [macAcquired(200, "online")];
		const got = await resolveUiDevice(ctx, { claim: true, runtime: "27" });
		if (!got.success) throw new Error(got.error.message);
		expect(got.data).toMatchObject({ udid: "U1", platform: "ios", action: "claimed", source: "claim" });
		expect(got.data.lease.resource).toMatchObject({ kind: "host-device", host: "warden-mac-1" });
		expect(got.data.lease.label).toBe(UI_LEASE_LABEL);
		expect(claims[0]?.join(" ")).toContain("--runtime 27");
		// the next verb drives the same device and claims nothing
		const next = await resolveUiDevice(ctx, { claim: true });
		expect(next.success && next.data.lease.id).toBe(got.data.lease.id);
		expect(claims).toHaveLength(1);
	});

	test("an online runner comes first", async () => {
		const { ctx, server } = setup();
		server.hosts = [runnerRow("mini")];
		server.acquire = [macAcquired(200, "online")];
		const got = await resolveUiDevice(ctx, { claim: true });
		expect(got.success && got.data.lease.resource).toMatchObject({ host: "mini" });
		expect(acquires(server)).toEqual([]);
	});

	test("a Mac that is going away is replaced", async () => {
		const { ctx, server } = setup("linux", ["h-warden-mac-1"]);
		server.acquire = [macAcquired(200, "online"), macAcquired(200, "online", 2)];
		const got = await resolveUiDevice(ctx, { claim: true });
		expect(got.success && got.data.lease.resource).toMatchObject({ host: "warden-mac-2" });
	});

	test.each([[[]], [[macAcquired(200, "online")]]])(
		"no credit, at first or after a stopping Mac: the billing link, no lease",
		async (before) => {
			const { ctx, server } = setup("linux", ["h-warden-mac-1"]);
			const billingUrl = "https://app.warden.test/billing";
			server.acquire = [
				...before,
				{ status: 402, body: { code: "CREDITS_EXHAUSTED", error: "no credit", billingUrl } },
			];
			const got = await resolveUiDevice(ctx, { claim: true });
			expect(!got.success && got.error).toMatchObject({ code: "credits_exhausted", details: { billingUrl } });
			expect(!got.success && got.error.message).toContain("The organization has no credit");
			expect(ctx.db.listLeases()).toEqual([]);
		}
	);

	test("a trial this machine cannot unlock is coded too", async () => {
		const { ctx, server } = setup();
		server.acquire = [{ status: 403, body: { code: "MACHINE_REQUIRED_FOR_TRIAL", error: "machine required" } }];
		const got = await resolveUiDevice(ctx, { claim: true });
		expect(!got.success && got.error.code).toBe("machine_required_for_trial");
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("nowhere to claim, or not signed in: coded, never a question", async () => {
		const none = setup();
		const got = await resolveUiDevice(none.ctx, { claim: true });
		expect(!got.success && got.error.code).toBe("NO_CAPACITY");
		const out = setup();
		out.ctx.env = { ...out.ctx.env, WARDEN_TOKEN: undefined };
		const refused = await resolveUiDevice(out.ctx, { claim: true });
		expect(!refused.success && refused.error.code).toBe("HOST_UNKNOWN");
	});

	test("on a Mac, for Android and for a phone it stays on this machine", async () => {
		for (const [os, flags] of [
			["darwin", {}],
			["linux", { platform: "android" }],
			["linux", { physical: true }],
		] as const) {
			const { ctx, server } = setup(os);
			await resolveUiDevice(ctx, { claim: true, ...flags });
			expect(server.calls).toEqual([]);
		}
	});
});
