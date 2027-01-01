import { afterEach, describe, expect, test } from "bun:test";
import type { Exec } from "@delacour/warden-core/exec";
import { putHost } from "@delacour/warden-core/hosts/registry";
import type { Platform } from "@delacour/warden-core/types";
import { err, ok } from "@delacour/warden-types/result";
import { type HostLease, hostLeases } from "../hosts/claim";
import { relayFailureLine } from "../hosts/relay-dial";
import { RELAY_NO_BARE_ANDROID } from "../hosts/tunnel";
import { acquires, macAcquired, signedInTo } from "../hosts/warden-mac.testing";
import { fakeServer } from "../remote/api.testing";
import { type TestContext, testContext } from "../testing";
import { createDevCommand, defaultDevDeps } from "./dev";
import {
	devOnHost,
	ensureDevAppOnHost,
	type HostDevRequest,
	hostDevConflicts,
	hostDevDeps,
	launchOnHost,
} from "./dev-host";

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

describe("dev --host: a bare React Native app", () => {
	function request(ctx: TestContext, platform: Platform): HostDevRequest {
		return {
			host: "mac",
			platform,
			owner: { kind: "agent", sessionId: "me", cwd: ctx.cwd },
			timeoutMs: 1_000,
			project: {
				project: { root: ctx.cwd, framework: "react-native", bundleId: { ios: "com.x", android: "com.x" } },
			} as HostDevRequest["project"],
			app: { eas: true, build: true },
			scheme: async () => err("a bare app has no dev-client scheme"),
			flags: { port: "8081:10", open: true },
		};
	}

	function lease(platform: Platform): HostLease {
		return {
			id: "L1",
			owner: { kind: "agent", sessionId: "me", cwd: "/repo" },
			resource: { kind: "host-device", host: "mac", remoteLeaseId: "R1", platform, id: "D1", name: "dev" },
			acquiredAt: 0,
			heartbeatAt: 0,
			ttlMs: 60_000,
		};
	}

	function recorded(exec?: Exec): { ctx: TestContext; calls: string[][] } {
		const calls: string[][] = [];
		const ctx = testContext([], {
			exec: async (cmd, opts) => {
				calls.push([...cmd]);
				return exec ? exec(cmd, opts) : { exitCode: 0, stdout: "", stderr: "" };
			},
		});
		ctxs.push(ctx);
		return { ctx, calls };
	}

	test.each([
		["ios", "http://127.0.0.1:8093", ["-RCT_jsLocation", "127.0.0.1:8093"]],
		["android", "http://10.0.2.2:8081", []],
	] as const)("%s: launched through the host's driver, no simctl / adb here", async (platform, url, args) => {
		const { ctx, calls } = recorded();
		const launched: unknown[] = [];
		const r = await launchOnHost(ctx, lease(platform), request(ctx, platform), "com.x", url, async () =>
			ok({
				app: {
					launch: async (bundleId, opts) => {
						launched.push([bundleId, opts]);
						return { success: true, data: undefined };
					},
					openUrl: async () => ({
						success: false,
						error: { code: "E_UNSUPPORTED", message: "no url here", retryable: false },
					}),
				},
				close: async () => void launched.push("closed"),
			})
		);
		expect(r).toEqual({ success: true, data: undefined });
		expect(launched).toEqual([["com.x", { args: [...args] }], "closed"]);
		expect(calls).toEqual([]);
	});

	test("Metro here is `react-native start`, not expo", async () => {
		const { ctx } = recorded();
		const spawned: string[][] = [];
		let owner = 0;
		const effects = hostDevDeps(
			ctx,
			{
				...defaultDevDeps,
				probe: async () => (owner++ === 0 ? { kind: "down" } : { kind: "ours" }),
				sleep: async () => {},
				spawn: (cmd) => {
					spawned.push(cmd);
					return { exited: new Promise(() => {}), kill: () => {} };
				},
				reactNativeBin: () => "/p/node_modules/.bin/react-native",
			},
			request(ctx, "ios"),
			"com.x"
		);
		if (!effects.success) throw new Error(effects.error);
		const metro = await effects.data.startMetro(8081);
		expect(metro.success).toBe(true);
		expect(spawned[0]?.slice(0, 2)).toEqual(["/p/node_modules/.bin/react-native", "start"]);
	});

	test("Android forwards the host's 8081, the only port the app dials; taken there is an error", async () => {
		const { ctx, calls } = recorded(async () => ({
			exitCode: 0,
			stdout: JSON.stringify([{ id: "P1", resource: { kind: "port", port: 8082 } }]),
			stderr: "",
		}));
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, wardenPath: "/w/warden", addedAt: 1 });
		const effects = hostDevDeps(ctx, defaultDevDeps, request(ctx, "android"), "com.x");
		if (!effects.success) throw new Error(effects.error);
		const tunnel = await effects.data.openTunnel(8085, "mac");
		expect(!tunnel.success && tunnel.error).toContain("port 8081 is in use on mac");
		expect(calls[0]?.join(" ")).toContain("port claim --from 8081 ");
		expect(calls.some((c) => c[0] === "adb" || c.includes("simctl"))).toBe(false);
	});

	test("Android on a runner is refused before anything runs there: only ssh opens 8081", async () => {
		const { ctx, calls } = recorded();
		putHost(ctx.db, {
			name: "mac",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "http://a", hostId: "h1" },
			addedAt: 1,
		});
		expect(await devOnHost(ctx, defaultDevDeps, request(ctx, "android"))).toBe(1);
		expect(ctx.stderr.join("\n")).toContain(RELAY_NO_BARE_ANDROID);
		expect(calls).toEqual([]);
	});
});

describe("dev --host on a runner", () => {
	function request(ctx: TestContext, over: Partial<HostDevRequest> = {}): HostDevRequest {
		return {
			host: "mini",
			platform: "ios",
			owner: { kind: "agent", sessionId: "me", cwd: ctx.cwd },
			timeoutMs: 1_000,
			project: {
				project: { root: ctx.cwd, framework: "expo", bundleId: { ios: "nz.example.app" } },
			} as HostDevRequest["project"],
			app: { eas: true, build: true },
			scheme: async () => ok("example"),
			flags: { port: "8300:10", open: false },
			...over,
		};
	}

	function runner(check: { exitCode: number; stdout: string; stderr: string }) {
		const remote: string[][] = [];
		const ctx = testContext([], {
			exec: async (cmd) => {
				remote.push(cmd.slice(cmd.indexOf("--") + 2));
				return check;
			},
		});
		ctxs.push(ctx);
		putHost(ctx.db, {
			name: "mini",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "http://a", hostId: "h1" },
			version: "0.21.0",
			addedAt: 1,
		});
		return { ctx, remote };
	}

	test("a runner whose warden cannot forward Metro is refused before a device is claimed", async () => {
		const { ctx, remote } = runner({ exitCode: 2, stdout: "", stderr: "refused: `__host-forward` is not allowed" });
		expect(await devOnHost(ctx, defaultDevDeps, request(ctx))).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("mini: its warden (0.21.0) is too old to reach Metro");
		expect(ctx.stderr.join("\n")).toContain("warden update");
		expect(remote).toEqual([["__host-forward", "--check"]]);
	});

	test("an offline runner gets the relay's advice, not ssh's", async () => {
		const { ctx } = runner({ exitCode: 255, stdout: "", stderr: relayFailureLine({ kind: "offline" }) });
		await devOnHost(ctx, defaultDevDeps, request(ctx));
		const said = ctx.stderr.join("\n");
		expect(said).toContain("offline");
		expect(said).not.toContain("ssh could not reach");
	});

	test("a claim the runner's policy refuses prints its words and exits 2, as `claim` does", async () => {
		const { ctx } = runner({ exitCode: 0, stdout: '{"ok":true,"v":1}\n', stderr: "" });
		const claim = async () => err("HOST_REFUSED\nthis runner takes no claims now");
		expect(await devOnHost(ctx, defaultDevDeps, request(ctx), { claim })).toBe(2);
		expect(ctx.stderr.join("\n")).toContain("this runner takes no claims now");
		expect(ctx.stderr.join("\n")).not.toContain("HOST_REFUSED");
	});

	test("the closing line names the Mac the claim moved to", async () => {
		const { ctx } = runner({ exitCode: 0, stdout: '{"ok":true,"v":1}\n', stderr: "" });
		const lease: HostLease = {
			id: "l1",
			resource: {
				kind: "host-device",
				platform: "ios",
				id: "U1",
				name: "warden-iphone-17-1",
				host: "other",
				remoteLeaseId: "r1",
			},
			owner: request(ctx).owner,
			acquiredAt: 0,
			heartbeatAt: 0,
			ttlMs: 1,
		};
		const code = await devOnHost(ctx, defaultDevDeps, request(ctx), {
			claim: async () => ok(lease),
			leasePort: async () => ok({ port: 8300, leaseId: "l2" }),
			startMetro: async () => ok({ url: "http://127.0.0.1:8300", exited: new Promise(() => {}), stop: async () => {} }),
			ensureApp: async () => ok({ source: "cache", hash: "h" }),
			openTunnel: async () => ok({ remotePort: 8091, exited: new Promise(() => {}), close: async () => {} }),
			launch: async () => ok(undefined),
			ready: () => {},
			hold: async () => ({ kind: "signal" }),
			release: async () => {},
		});
		expect(code).toBe(0);
		expect(ctx.stderr.join("\n")).toContain("dev on other: stopped");
	});

	test("one that can goes on to the claim", async () => {
		const { ctx } = runner({ exitCode: 0, stdout: '{"ok":true,"v":1}\n', stderr: "" });
		const claim = async () => err("claim reached");
		expect(await devOnHost(ctx, defaultDevDeps, request(ctx), { claim })).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("claim reached");
	});

	test("--host cloud starts a Warden Mac, and only once the request itself is sound", async () => {
		for (const [flags, asked] of [
			[{ port: "8300:10", ttl: "soon", open: false }, 0],
			[{ port: "no", open: false }, 0],
			[{ port: "8300:10", wait: "soon", open: false }, 0],
			[{ port: "8300:10", open: false }, 1],
		] as const) {
			const { ctx, remote } = runner({ exitCode: 0, stdout: '{"ok":true,"v":1}\n', stderr: "" });
			const server = fakeServer();
			server.acquire = [macAcquired(200, "online")];
			ctx.fetch = server.fetch;
			ctx.env = { ...ctx.env, ...signedInTo(server) };
			const claim = async () => err("claim reached");
			expect(await devOnHost(ctx, defaultDevDeps, request(ctx, { host: "cloud", flags }), { claim })).toBe(1);
			expect(acquires(server)).toHaveLength(asked);
			expect(remote.filter((cmd) => cmd.includes("__host-forward"))).toHaveLength(asked);
		}
	});

	test("the claim moved to another Warden Mac: the forward and the session follow the lease", async () => {
		const { ctx, remote } = runner({ exitCode: 1, stdout: "", stderr: "stop here" });
		putHost(ctx.db, {
			name: "other",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "http://a", hostId: "h2" },
			addedAt: 1,
		});
		const effects = hostDevDeps(ctx, defaultDevDeps, request(ctx), "nz.example.app");
		if (!effects.success) throw new Error(effects.error);
		const r = await effects.data.openTunnel(8300, "other");
		expect(!r.success && r.error).toStartWith("other:");
		expect(remote[0]?.slice(0, 2)).toEqual(["port", "claim"]);
	});
});
