import { afterEach, describe, expect, test } from "bun:test";
import { WARDEN_ANDROID_ABI_ENV } from "@delacour/warden-core/builds/android-abi";
import type { ExecResult } from "@delacour/warden-core/exec";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { parseClaimFlags } from "../claim-flags";
import { type TestContext, testContext } from "../testing";
import { hostRun, RELAYED_MAX_DEVICES } from "./session";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "" });

function setup(platform: "ios" | "android", count = 1, relayed = false) {
	const remote: string[][] = [];
	const abis: Array<string | undefined> = [];
	const ctx = testContext([], {
		exec: async (cmd) => {
			const args = cmd.slice(cmd.indexOf("warden") + 1);
			remote.push([...args]);
			if (args[0] === "version") return ok('{"version":"1.0.0","arch":"arm64"}');
			if (args[0] !== "claim") return ok('{"released":["R1"],"shutdown":[],"notes":[]}');
			return ok(JSON.stringify({ leases: [{ leaseId: "R1", platform, udid: "D1", name: "device-1" }] }));
		},
	});
	ctxs.push(ctx);
	putHost(ctx.db, {
		name: "mini",
		ssh: { hostname: "mini" },
		addedAt: 1,
		...(relayed ? { relay: { apiUrl: "https://api.example.test", hostId: "h1" } } : {}),
	});
	const flags = parseClaimFlags(platform, { count: String(count) });
	if (!flags.success) throw new Error(flags.error);
	const run = hostRun(
		{
			name: "e2e",
			host: "mini",
			platform,
			owner: { kind: "agent", sessionId: "s1", cwd: "/" },
			claim: {},
			app: {} as never,
		},
		{
			pid: process.pid,
			every: () => () => {},
			keepalive: () => {},
			buildApp: async (buildCtx) => {
				abis.push(buildCtx.env[WARDEN_ANDROID_ABI_ENV]);
				return { success: true, data: { appPath: "/cache/app.apk", hash: "h1", source: "cache", installed: false } };
			},
			install: async () => ({ success: true, data: "/host/uploads/h1/app.apk" }),
		}
	);
	const claim = () => run.claim(ctx, { flags: flags.data, ports: [] }, { aborted: () => false });
	return { ctx, run, claim, remote, abis };
}

describe("hostRun", () => {
	test("an Android build is resolved for the host's CPU; the job env names the host's copy", async () => {
		const { run, claim, abis } = setup("android");
		const session = await claim();
		expect(session.success).toBe(true);
		expect(abis).toEqual(["arm64-v8a"]);
		expect(run.jobEnv("D1")).toMatchObject({ WARDEN_HOST: "mini", WARDEN_APP_PATH: "/host/uploads/h1/app.apk" });
		expect(run.jobEnv("other")).toEqual({});
	});

	test("this shell's perf captures and lease id never reach a spec on a host", async () => {
		const { ctx, claim } = setup("ios");
		ctx.env = { ...ctx.env, WARDEN_PERF: "react", WARDEN_LEASE_ID: "l_local" };
		const session = await claim();
		if (!session.success) throw new Error(session.error);
		expect(session.data.env.WARDEN_PERF).toBeUndefined();
		expect(session.data.env.WARDEN_LEASE_ID).toBeUndefined();
	});

	test("a relayed runner takes no more devices than leave channels for the heartbeats", async () => {
		const { claim, remote } = setup("ios", RELAYED_MAX_DEVICES + 1, true);
		const session = await claim();
		expect(session.success ? "" : session.error).toContain(`--count ${RELAYED_MAX_DEVICES}`);
		expect(remote).toEqual([]);
	});
});
