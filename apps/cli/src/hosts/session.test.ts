import { afterEach, describe, expect, test } from "bun:test";
import { WARDEN_ANDROID_ABI_ENV } from "@delacour/warden-core/builds/android-abi";
import type { ExecResult } from "@delacour/warden-core/exec";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { parseClaimFlags } from "../claim-flags";
import { type TestContext, testContext } from "../testing";
import { hostRun, RELAYED_MAX_DEVICES } from "./session";
import { relayRefuses } from "./warden-mac.testing";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "" });

function setup(platform: "ios" | "android", count = 1, relayed = false, warm?: boolean) {
	const remote: string[][] = [];
	const waited: string[][] = [];
	const abis: Array<string | undefined> = [];
	const order: string[] = [];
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
			...(warm !== undefined ? { warm } : {}),
		},
		{
			pid: process.pid,
			every: () => () => {},
			keepalive: () => {},
			buildApp: async (buildCtx) => {
				abis.push(buildCtx.env[WARDEN_ANDROID_ABI_ENV]);
				return { success: true, data: { appPath: "/cache/app.apk", hash: "h1", source: "cache", installed: false } };
			},
			install: async () => {
				order.push("install");
				return { success: true, data: "/host/uploads/h1/app.apk" };
			},
			ready: async (_ctx, leases) => {
				order.push("ready");
				waited.push(leases.map((l) => l.resource.id));
				return new Map();
			},
		}
	);
	const claim = () => run.claim(ctx, { flags: flags.data, ports: [] }, { aborted: () => false });
	return { ctx, run, claim, remote, abis, waited, order };
}

describe("hostRun", () => {
	test("an Android build is resolved for the host's CPU; the job env names the host's copy", async () => {
		const { run, claim, abis } = setup("android");
		const session = await claim();
		expect(session.success).toBe(true);
		expect(abis).toEqual(["arm64-v8a"]);
		expect(run.jobEnv("D1")).toMatchObject({
			WARDEN_HOST: "mini",
			WARDEN_HOST_LEASE: "R1",
			WARDEN_APP_PATH: "/host/uploads/h1/app.apk",
		});
		expect(run.jobEnv("other")).toEqual({});
	});

	test("this shell's perf captures and lease id never reach a spec on a host", async () => {
		const { ctx, claim } = setup("ios");
		ctx.env = { ...ctx.env, WARDEN_PERF: "react", WARDEN_LEASE_ID: "l_local", WARDEN_HOST_LEASE: "R_old" };
		const session = await claim();
		if (!session.success) throw new Error(session.error);
		expect(session.data.env.WARDEN_PERF).toBeUndefined();
		expect(session.data.env.WARDEN_LEASE_ID).toBeUndefined();
		expect(session.data.env.WARDEN_HOST_LEASE).toBeUndefined();
	});

	test("a relayed runner takes no more devices than leave channels for the heartbeats", async () => {
		const { claim, remote } = setup("ios", RELAYED_MAX_DEVICES + 1, true);
		const session = await claim();
		expect(session.success ? "" : session.error).toContain(`--count ${RELAYED_MAX_DEVICES}`);
		expect(remote).toEqual([]);
	});

	test("a claim that moved to another Warden Mac runs there: driver, keepalive and release", async () => {
		const macs = ["warden-mac-1", "warden-mac-2"];
		const dialled: string[] = [];
		const kept: string[] = [];
		const ctx = testContext([], {
			exec: async (cmd) => {
				const hostId = cmd[cmd.indexOf("--host-id") + 1] ?? "?";
				dialled.push(`${cmd.includes("claim") ? "claim" : "other"} ${hostId}`);
				if (!cmd.includes("claim")) return ok('{"released":["R1"],"shutdown":[],"notes":[]}');
				if (hostId === "h-warden-mac-1") return relayRefuses();
				return ok(JSON.stringify({ leases: [{ leaseId: "R1", platform: "ios", udid: "D1", name: "device-1" }] }));
			},
		});
		ctxs.push(ctx);
		for (const name of macs) {
			putHost(ctx.db, {
				name,
				ssh: { hostname: "relay" },
				addedAt: 1,
				relay: { apiUrl: "https://api.example.test", hostId: `h-${name}` },
			});
		}
		const flags = parseClaimFlags("ios", {});
		if (!flags.success) throw new Error(flags.error);
		const run = hostRun(
			{
				name: "run",
				host: "warden-mac-1",
				replace: async () => ({ success: true, data: "warden-mac-2" }),
				platform: "ios",
				owner: { kind: "agent", sessionId: "s1", cwd: "/" },
				claim: {},
			},
			{
				pid: process.pid,
				every: () => () => {},
				keepalive: (_ctx, host) => void kept.push(host),
				buildApp: async () => ({ success: false, error: "no app" }),
				ready: async () => new Map(),
			}
		);
		const session = await run.claim(ctx, { flags: flags.data, ports: [] }, { aborted: () => false });
		if (!session.success) throw new Error(session.error);
		expect(run.jobEnv("D1").WARDEN_HOST).toBe("warden-mac-2");
		expect(run.jobEnv("D1").WARDEN_HOST_DRIVER).toContain("h-warden-mac-2");
		expect(kept).toEqual(["warden-mac-2"]);
		await session.data.release();
		expect(dialled).toEqual(["claim h-warden-mac-1", "claim h-warden-mac-2", "other h-warden-mac-2"]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("an iOS device is waited for before the app is sent to it", async () => {
		const { ctx, claim, waited, order } = setup("ios");
		ctx.env = { ...ctx.env, WARDEN_HOST_WARM: undefined };
		expect((await claim()).success).toBe(true);
		expect(waited).toEqual([["D1"]]);
		expect(order).toEqual(["ready", "install"]);
	});

	test("warm: false sends the app without waiting for the device", async () => {
		const { ctx, claim, waited, order } = setup("ios", 1, false, false);
		ctx.env = { ...ctx.env, WARDEN_HOST_WARM: undefined };
		expect((await claim()).success).toBe(true);
		expect(waited).toEqual([]);
		expect(order).toEqual(["install"]);
	});
});
