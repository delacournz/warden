import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExecResult } from "@delacour/warden-core/exec";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { ok } from "@delacour/warden-types/result";
import { resolveBroker } from "../agent-ui/broker-client";
import { brokerSocketFor } from "../dev-broker/profile-client";
import { listDevSessions, writeDevSession } from "../dev-session";
import { BUNDLE_OK, BUNDLE_SYNTAX_ERROR } from "../dev-tui/metro-log.testing";
import { type HostLease, hostLeases } from "../hosts/claim";
import type { HostDevDeps } from "../hosts/dev";
import { wardenTools } from "../mcp/tools";
import type { MetroProc } from "../metro";
import { type TestContext, testContext } from "../testing";
import { type DevDeps, type DevSpawnOutput, defaultDevDeps } from "./dev";
import { devControl } from "./dev-control";
import { devOnHost, type HostDevRequest } from "./dev-host";
import { type DevLogsDeps, devLogs } from "./dev-logs";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const logDeps: DevLogsDeps = { isAlive: () => true, sleep: async () => {}, interrupt: () => () => {} };

function hostContext(): TestContext {
	const ctx = testContext(["ios", "--host", "mac"], {
		exec: async (): Promise<ExecResult> => ({ exitCode: 0, stdout: '{"released":["R1"]}', stderr: "" }),
	});
	ctxs.push(ctx);
	putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
	return ctx;
}

function hostLease(ctx: TestContext): HostLease {
	const inserted = ctx.db.insertLease(
		{
			resource: {
				kind: "host-device",
				host: "mac",
				remoteLeaseId: "R1",
				platform: "ios",
				id: "HOST-UDID",
				name: "iPhone 17",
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

/** A Metro that prints `log` (when its output is recorded) and runs until it is killed. */
function fakeMetro(log: string, outputs: DevSpawnOutput[]): DevDeps {
	return {
		...defaultDevDeps,
		isPortFree: async () => true,
		probe: async () => ({ kind: "ours" }),
		sleep: async () => {},
		onSignal: () => () => {},
		spawn: (_cmd, _env, _cwd, stdout): MetroProc => {
			outputs.push(stdout);
			if (typeof stdout === "object") stdout.onData(new TextEncoder().encode(log));
			let exit: (code: number) => void = () => {};
			const exited = new Promise<number>((resolve) => {
				exit = resolve;
			});
			return { exited, kill: () => exit(0) };
		},
	};
}

function request(ctx: TestContext, json: boolean, showSecrets = false): HostDevRequest {
	return {
		host: "mac",
		platform: "ios",
		owner: { kind: "agent", sessionId: "me", cwd: ctx.cwd },
		timeoutMs: 1000,
		project: {
			projectKey: "example",
			project: {
				name: "example",
				root: ctx.cwd,
				bundleId: { ios: "nz.example.app" },
				build: { ios: "", android: "" },
				buildConfiguration: "Debug",
				origin: "config",
			},
		} as HostDevRequest["project"],
		app: {} as HostDevRequest["app"],
		scheme: async () => ok("example"),
		flags: {
			port: "8300:10",
			open: false,
			...(json ? { json: true as const } : {}),
			...(showSecrets ? { showSecrets: true as const } : {}),
		},
	};
}

/** `devOnHost` with the host's side faked; `during` runs while the session is held. */
async function session(
	ctx: TestContext,
	deps: DevDeps,
	during: () => Promise<void>,
	json = true,
	showSecrets = false
): Promise<number> {
	const lease = hostLease(ctx);
	const effects: Partial<HostDevDeps> = {
		claim: async () => ok(lease),
		ensureApp: async () => ok({ source: "cache", hash: "h" }),
		openTunnel: async () => ok({ remotePort: 9000, exited: new Promise<number>(() => {}), close: async () => {} }),
		hold: async () => {
			// the log is flushed every 250 ms
			await Bun.sleep(300);
			await during();
			return { kind: "signal" };
		},
	};
	return devOnHost(ctx, deps, request(ctx, json, showSecrets), effects);
}

describe("warden dev --host: the session", () => {
	test("dev logs finds it, with and without --udid, and reads its Metro log", async () => {
		const ctx = hostContext();
		const outputs: DevSpawnOutput[] = [];
		const seen: string[][] = [];
		const code = await session(ctx, fakeMetro(BUNDLE_OK + BUNDLE_SYNTAX_ERROR, outputs), async () => {
			for (const udid of [undefined, "HOST-UDID"]) {
				const reader = hostContext();
				reader.env = ctx.env;
				expect(
					await devLogs(reader, { json: true, kind: "bundle_failed,error", ...(udid ? { udid } : {}) }, logDeps)
				).toBe(0);
				seen.push(reader.stdout.map((l) => JSON.parse(l).kind));
			}
		});
		expect(code).toBe(0);
		expect(seen).toEqual([["bundle_failed"], ["bundle_failed"]]);
		expect(outputs).toMatchObject([{ kind: "tee", to: "stderr" }]);
	});

	test("MCP dev_sessions lists it with its host, and it is gone once dev ends", async () => {
		const ctx = hostContext();
		let listed: unknown;
		await session(ctx, fakeMetro(BUNDLE_OK, []), async () => {
			const tool = wardenTools().find((t) => t.name === "dev_sessions");
			listed = await tool?.run(ctx.env, {});
		});
		expect(listed).toMatchObject({
			success: true,
			data: [{ host: "mac", deviceId: "HOST-UDID", platform: "ios", projectRoot: ctx.cwd }],
		});
		const after = listDevSessions(ctx.env);
		expect(after.success && after.data).toEqual([]);
	});

	test("beside another session, --udid is needed", async () => {
		const ctx = hostContext();
		writeDevSession(ctx.env, {
			version: 1,
			leaseId: "L-local",
			pid: process.pid,
			platform: "ios",
			deviceId: "UDID-LOCAL",
			port: 8101,
			metroUrl: "http://127.0.0.1:8101",
			logDir: "/nowhere",
			projectRoot: ctx.cwd,
			startedAt: "2026-01-01T00:00:00.000Z",
		});
		await session(ctx, fakeMetro(BUNDLE_OK, []), async () => {
			const reader = hostContext();
			reader.env = ctx.env;
			expect(await devLogs(reader, {}, logDeps)).toBe(1);
			expect(reader.stderr.join("\n")).toContain("HOST-UDID on mac");
			expect(reader.stderr.join("\n")).toContain("pass --udid");
			expect(await devLogs(reader, { udid: "HOST-UDID" }, logDeps)).toBe(0);
		});
	});

	test("at a terminal Metro keeps it: nothing is recorded", async () => {
		const ctx = hostContext();
		ctx.ui.interactive = true;
		const outputs: DevSpawnOutput[] = [];
		await session(ctx, { ...fakeMetro(BUNDLE_OK, outputs), stdoutTty: true }, async () => {}, false);
		expect(outputs).toEqual(["inherit"]);
	});

	test("what is passed on is masked and metro.log is not; --show-secrets passes it on as it is", async () => {
		const secret = "LOG password=fake-0001";
		const shown = async (json: boolean, showSecrets: boolean) => {
			const ctx = hostContext();
			ctx.ui.interactive = true;
			const outputs: DevSpawnOutput[] = [];
			const deps = { ...fakeMetro(`${secret}\n`, outputs), stdoutTty: false };
			let recorded = "";
			await session(
				ctx,
				deps,
				async () => {
					const sessions = listDevSessions(ctx.env);
					const dir = sessions.success ? sessions.data[0]?.logDir : undefined;
					recorded = readFileSync(join(dir ?? "", "metro.log"), "utf8");
				},
				json,
				showSecrets
			);
			expect(recorded).toContain(secret);
			const out = outputs[0];
			if (typeof out !== "object" || out.kind !== "tee") throw new Error("not a tee");
			return out.mask?.(secret);
		};
		expect(await shown(true, false)).toBe("LOG password=[redacted]");
		expect(await shown(false, false)).toBe("LOG password=[redacted]");
		expect(await shown(true, true)).toBeUndefined();
	});

	test("without a terminal, plain output is recorded and still goes to stdout", async () => {
		const ctx = hostContext();
		const outputs: DevSpawnOutput[] = [];
		await session(ctx, fakeMetro(BUNDLE_OK, outputs), async () => {}, false);
		expect(outputs).toMatchObject([{ kind: "tee", to: "stdout" }]);
	});

	test("a command for this Mac's session still needs no --udid beside a host one", async () => {
		const ctx = hostContext();
		writeDevSession(ctx.env, {
			version: 1,
			leaseId: "L-local",
			pid: process.pid,
			platform: "ios",
			deviceId: "UDID-LOCAL",
			port: 8101,
			metroUrl: "http://127.0.0.1:8101",
			logDir: "/nowhere",
			projectRoot: ctx.cwd,
			startedAt: "2026-01-01T00:00:00.000Z",
			controlSocket: "/nowhere/control.sock",
			brokerSocket: "/nowhere/broker.sock",
		});
		await session(ctx, fakeMetro(BUNDLE_OK, []), async () => {
			const reader = hostContext();
			reader.env = ctx.env;
			await devControl(reader, "status", [], {}, { isAlive: () => true });
			expect(reader.stderr.join("\n")).not.toContain("running dev sessions");
			expect(reader.stderr.join("\n")).toContain("/nowhere/control.sock");
			expect(brokerSocketFor(ctx.env, {})).toEqual({ success: true, data: "/nowhere/broker.sock" });
			const broker = await resolveBroker({ env: ctx.env });
			expect(!broker.success && broker.error.code).not.toBe("ambiguous_device");
		});
	});

	test("a serial both Macs use: --udid is this Mac's session, the lease id names the host's", async () => {
		const ctx = hostContext();
		writeDevSession(ctx.env, {
			version: 1,
			leaseId: "L-local",
			pid: process.pid,
			platform: "ios",
			// the host's device id, as two `emulator-5554`s are
			deviceId: "HOST-UDID",
			port: 8101,
			metroUrl: "http://127.0.0.1:8101",
			logDir: "/nowhere",
			projectRoot: ctx.cwd,
			startedAt: "2026-01-01T00:00:00.000Z",
			controlSocket: "/nowhere/control.sock",
			brokerSocket: "/nowhere/broker.sock",
		});
		await session(ctx, fakeMetro(BUNDLE_SYNTAX_ERROR, []), async () => {
			const listed = listDevSessions(ctx.env);
			const hostLease = (listed.success ? listed.data : []).find((s) => s.host === "mac")?.leaseId ?? "";
			const reader = hostContext();
			reader.env = ctx.env;
			await devControl(reader, "status", [], { udid: "HOST-UDID" }, { isAlive: () => true });
			expect(reader.stderr.join("\n")).toContain("/nowhere/control.sock");
			expect(brokerSocketFor(ctx.env, { udid: "HOST-UDID" })).toEqual({ success: true, data: "/nowhere/broker.sock" });

			reader.stderr.length = 0;
			expect(await devLogs(reader, {}, logDeps)).toBe(1);
			expect(reader.stderr.join("\n")).toContain(`lease ${hostLease}`);
			expect(reader.stderr.join("\n")).toContain("lease id");

			// this Mac's session (its log is nowhere), then the host's
			reader.stderr.length = 0;
			expect(await devLogs(reader, { udid: "HOST-UDID" }, logDeps)).toBe(1);
			expect(reader.stderr.join("\n")).toContain("no Metro log at /nowhere");
			expect(await devLogs(reader, { udid: hostLease }, logDeps)).toBe(0);
			expect(reader.stdout.join("\n")).toContain("Unexpected token");
		});
	});

	test("devtools lookups say a host session has no broker, not how to enable one", async () => {
		const ctx = hostContext();
		await session(ctx, fakeMetro(BUNDLE_OK, []), async () => {
			const errors: ({ message: string; hint?: string } | undefined)[] = [];
			for (const query of [{}, { udid: "HOST-UDID" }]) {
				const broker = await resolveBroker({ env: ctx.env, ...query });
				const profile = brokerSocketFor(ctx.env, query);
				errors.push(broker.success ? undefined : broker.error, profile.success ? undefined : profile.error);
			}
			for (const error of errors) {
				expect(error?.message).toContain("`dev --host` session (mac) has no devtools broker");
				expect(error?.hint).not.toContain("enable");
			}
		});
	});

	test("dev enable says a host session has no controls", async () => {
		const ctx = hostContext();
		await session(ctx, fakeMetro(BUNDLE_OK, []), async () => {
			const reader = hostContext();
			reader.env = ctx.env;
			expect(await devControl(reader, "enable", ["hud"], {}, { isAlive: () => true })).toBe(1);
			expect(reader.stderr.join("\n")).toContain("not on a `dev --host` session (mac)");
		});
	});
});
