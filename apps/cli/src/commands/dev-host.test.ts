import { afterEach, describe, expect, test } from "bun:test";
import { ok } from "@delacour/warden-types/result";
import { type HostLease, hostLeases } from "../hosts/claim";
import { type TestContext, testContext } from "../testing";
import { createDevCommand, defaultDevDeps } from "./dev";
import { ensureDevAppOnHost, hostDevConflicts } from "./dev-host";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

describe("hostDevConflicts", () => {
	test("names the flags a host run can't honour", () => {
		expect(hostDevConflicts({})).toEqual([]);
		expect(hostDevConflicts({ udid: "U", installMode: "fresh", hud: true, devtools: false })).toEqual([
			"--udid",
			"--install-mode",
			"--hud",
		]);
	});
});

describe("warden dev --host", () => {
	test("refuses the flags it can't honour before anything is read or leased", async () => {
		const ctx = testContext(["ios", "--host", "mac", "--udid", "U1", "--lease", "L1"]);
		ctxs.push(ctx);
		expect(await createDevCommand(defaultDevDeps).run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("--host can't be used with --udid, --lease");
		expect(ctx.db.listLeases()).toEqual([]);
	});
});

describe("dev --host: the app step", () => {
	function androidLease(ctx: TestContext): HostLease {
		const inserted = ctx.db.insertLease(
			{
				resource: {
					kind: "host-device",
					host: "mac",
					remoteLeaseId: "R1",
					platform: "android",
					id: "emulator-5554",
					name: "emu",
				},
				owner: { kind: "agent", sessionId: "me", cwd: ctx.cwd },
				ttlMs: 60_000,
			},
			ctx.now()
		);
		const [held] = hostLeases([inserted]);
		if (!held) throw new Error("not a host lease");
		return held;
	}

	test.each([
		["arm64", "arm64-v8a"],
		["x64", "x86_64"],
	])("a %s host builds Android with WARDEN_ANDROID_ABI=%s", async (arch, abi) => {
		const ctx = testContext([]);
		ctxs.push(ctx);
		const seen: Array<string | undefined> = [];
		const r = await ensureDevAppOnHost(
			ctx,
			{ owner: { kind: "agent", sessionId: "me", cwd: ctx.cwd }, platform: "android", app: { eas: true, build: true } },
			androidLease(ctx),
			{
				arch: async () => ok(arch),
				install: async () => ok("/h/app.apk"),
				ensureAppFor: async (c) => {
					seen.push(c.env.WARDEN_ANDROID_ABI);
					return ok({ appPath: "/c/app.apk", hash: "h1", source: "build", installed: false });
				},
			}
		);
		expect(r).toEqual({ success: true, data: { source: "build", hash: "h1" } });
		expect(seen).toEqual([abi]);
	});
});
