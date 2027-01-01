import { afterEach, describe, expect, test } from "bun:test";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { driverLease, type FakeHost, fakeHost } from "../hosts/fake-host.testing";
import { acquires, macAcquired, relayRefuses, signedInTo } from "../hosts/warden-mac.testing";
import type { ChildHandle } from "../lease-session";
import { fakeServer } from "../remote/api.testing";
import { OWNER_ENV } from "../simctl.testing";
import { type ScriptedUi, type TestContext, testContext } from "../testing";
import { createRunCommand, type RunDeps } from "./run";

let ctx: TestContext;
afterEach(() => ctx?.cleanup());

type Harness = {
	deps: RunDeps;
	spawned: Array<{ cmd: string[]; env: Record<string, string | undefined> }>;
	kills: string[];
	signals: Map<string, () => void>;
	installed: string[];
	finish: (code: number) => void;
};

function harness(): Harness {
	let resolveExit: (code: number) => void = () => {};
	const h: Harness = {
		spawned: [],
		kills: [],
		signals: new Map(),
		installed: [],
		finish: (code) => resolveExit(code),
		deps: {
			pid: 777,
			isPortFree: async () => true,
			spawn: (cmd, env): ChildHandle => {
				h.spawned.push({ cmd, env });
				return {
					exited: new Promise<number>((resolve) => {
						resolveExit = resolve;
					}),
					kill: (signal) => {
						h.kills.push(signal);
						resolveExit(130);
					},
				};
			},
			onSignal: (signal, handler) => {
				h.signals.set(signal, handler);
				return () => h.signals.delete(signal);
			},
			every: () => () => {},
			hostReady: async () => new Map(),
			keepalive: () => {},
			buildApp: async () => ({
				success: true,
				data: { appPath: "/cache/App.app", hash: "h1", source: "cache", installed: false },
			}),
			installOnHost: async (_ctx, lease) => {
				h.installed.push(lease.resource.id);
				return { success: true, data: "/host/uploads/h1/App.app" };
			},
		},
	};
	return h;
}

function setup(argv: string[], opts: { relayed?: boolean } = {}): FakeHost {
	const host = fakeHost();
	ctx = testContext(argv, { exec: host.exec });
	ctx.env = { ...ctx.env, ...OWNER_ENV };
	putHost(ctx.db, {
		name: "mini",
		ssh: { hostname: "mini.tail" },
		addedAt: 1,
		...(opts.relayed ? { relay: { apiUrl: "https://api.example.test", hostId: "h1" } } : {}),
	});
	return host;
}

const run = (h: Harness) => createRunCommand(h.deps).run(ctx);
const releases = (host: FakeHost) => host.remote.filter((a) => a[0] === "release");
const said = (): string => [...ctx.stderr, ...(ctx.ui as ScriptedUi).events].join("\n");
const until = async (cond: () => boolean): Promise<void> => {
	for (let i = 0; i < 500 && !cond(); i++) await Bun.sleep(1);
};

const ARGV = ["ios", "--host", "mini", "--count", "2", "--", "bun", "e2e"];

describe("warden run --host", () => {
	test("claims on the host, names its devices in the env, releases, passes the exit code", async () => {
		const host = setup(ARGV);
		const h = harness();
		const running = run(h);
		await until(() => h.spawned.length > 0);
		const env = h.spawned[0]?.env ?? {};
		expect(env.WARDEN_HOST).toBe("mini");
		expect(env.WARDEN_UDIDS).toBe("HOST-UDID-1,HOST-UDID-2");
		expect(env.WARDEN_UDID).toBe("HOST-UDID-1");
		expect(env.WARDEN_UDID_1).toBe("HOST-UDID-2");
		expect(driverLease(env.WARDEN_HOST_DRIVER)).toBe("R1");
		expect(driverLease(env.WARDEN_HOST_DRIVER_0)).toBe("R1");
		expect(driverLease(env.WARDEN_HOST_DRIVER_1)).toBe("R2");
		expect(env.WARDEN_HOST_LEASE_0).toBe("R1");
		expect(env.WARDEN_HOST_LEASE_1).toBe("R2");
		// a script that moves to device 1 by udid and driver alone must not profile device 0
		expect(env.WARDEN_HOST_LEASE).toBeUndefined();
		expect(env.WARDEN_LEASE_ID).toBeUndefined();
		// in `WARDEN_UDIDS` order
		const udidOf = (id: string) => ctx.db.getLease(id)?.resource;
		expect(env.WARDEN_LEASE_IDS?.split(",").map(udidOf)).toMatchObject([{ id: "HOST-UDID-1" }, { id: "HOST-UDID-2" }]);
		h.finish(3);
		expect(await running).toBe(3);
		expect(releases(host)).toEqual([["release", "R1", "R2", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
		expect(host.local).toEqual([]);
	});

	test.each([
		["a command that succeeded", [], undefined, 0, true],
		["a command that failed", [], undefined, 3, false],
		["--no-shutdown", ["--no-shutdown"], undefined, 0, false],
		["CI", [], "true", 0, false],
	])("after %s", async (_what, flags, ci, code, down) => {
		const host = setup(["ios", "--host", "mini", ...flags, "--", "true"]);
		ctx.env = { ...ctx.env, CI: ci };
		const h = harness();
		const running = run(h);
		await until(() => h.spawned.length > 0);
		h.finish(code);
		expect(await running).toBe(code);
		expect(releases(host)).toEqual([["release", "R1", "--json", ...(down ? ["--shutdown"] : [])]]);
	});

	test("Ctrl-C leaves the devices up even when the command then exits 0", async () => {
		const host = setup(["ios", "--host", "mini", "--", "true"]);
		const h = harness();
		const spawn = h.deps.spawn;
		h.deps.spawn = (...args) => ({ ...spawn(...args), kill: () => h.finish(0) });
		const running = run(h);
		await until(() => h.spawned.length > 0);
		h.signals.get("SIGINT")?.();
		expect(await running).toBe(0);
		expect(releases(host)).toEqual([["release", "R1", "--json"]]);
	});

	test("--app installs on each device there", async () => {
		setup(["ios", "--host", "mini", "--app", "--", "true"]);
		const h = harness();
		const running = run(h);
		await until(() => h.spawned.length > 0);
		expect(h.installed).toEqual(["HOST-UDID-1"]);
		expect(h.spawned[0]?.env.WARDEN_APP_PATH).toBe("/host/uploads/h1/App.app");
		h.finish(0);
		expect(await running).toBe(0);
	});

	test("queues on the host at normal, as locally", async () => {
		const host = setup(["ios", "--host", "mini", "--", "true"]);
		const h = harness();
		const running = run(h);
		await until(() => h.spawned.length > 0);
		h.finish(0);
		await running;
		const claim = host.remote.find((a) => a[0] === "claim") ?? [];
		expect(claim[claim.indexOf("--priority") + 1]).toBe("normal");
	});

	test("--app --kind dev is refused before any claim", async () => {
		const host = setup(["ios", "--host", "mini", "--app", "--kind", "dev", "--", "true"]);
		expect(await run(harness())).toBe(1);
		expect(said()).toContain("needs Metro");
		expect(host.remote).toEqual([]);
	});

	test("Ctrl-C while the command runs releases and exits 130", async () => {
		const host = setup(ARGV);
		const h = harness();
		const running = run(h);
		await until(() => h.spawned.length > 0);
		h.signals.get("SIGINT")?.();
		expect(await running).toBe(130);
		expect(h.kills).toEqual(["SIGINT"]);
		expect(releases(host)).toEqual([["release", "R1", "R2", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("Ctrl-C while the device is waited for releases it and runs nothing", async () => {
		const host = setup(ARGV);
		ctx.env = { ...ctx.env, WARDEN_HOST_WARM: undefined };
		const h = harness();
		h.deps.hostReady = async () => {
			h.signals.get("SIGINT")?.();
			return new Map();
		};
		expect(await run(h)).toBe(130);
		expect(h.spawned).toEqual([]);
		expect(releases(host)).toEqual([["release", "R1", "R2", "--json"]]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("--port on a relayed host is refused as on any host", async () => {
		const host = setup(["ios", "--host", "mini", "--port", "8091:20", "--", "true"], { relayed: true });
		expect(await run(harness())).toBe(1);
		expect(said()).toContain("--host does not support --port");
		expect(host.remote).toEqual([]);
	});

	test("--adopt is refused before any claim", async () => {
		const host = setup(["ios", "--host", "mini", "--adopt", "--", "true"]);
		expect(await run(harness())).toBe(1);
		expect(said()).toContain("--host does not support --adopt");
		expect(host.remote).toEqual([]);
	});

	test("a relayed host caps --count", async () => {
		const host = setup(["ios", "--host", "mini", "--count", "7", "--", "true"], { relayed: true });
		expect(await run(harness())).toBe(1);
		expect(said()).toContain("--count 6 at most");
		expect(host.remote).toEqual([]);
	});
});

describe("warden run --host auto|cloud on a Warden Mac", () => {
	function onMac(argv: string[]) {
		const host = setup(argv);
		const server = fakeServer();
		server.acquire = [macAcquired(200, "online")];
		ctx.fetch = server.fetch;
		ctx.env = { ...ctx.env, ...signedInTo(server) };
		return { host, server };
	}

	test("the command gets the Mac's device", async () => {
		for (const pick of ["auto", "cloud"]) {
			const { host, server } = onMac(["ios", "--host", pick, "--", "true"]);
			const h = harness();
			const running = run(h);
			await until(() => h.spawned.length > 0);
			expect(h.spawned[0]?.env.WARDEN_HOST).toBe("warden-mac-1");
			h.finish(0);
			expect(await running).toBe(0);
			expect(acquires(server)).toHaveLength(1);
			expect(releases(host)).toHaveLength(1);
			ctx.cleanup();
		}
	});

	test("what no Mac could do is refused before one is asked for", async () => {
		for (const [flags, why] of [
			[["--port", "8091:20"], "--host does not support --port"],
			[["--count", "7"], "--count 6 at most"],
			[["--wait", "soon"], "soon"],
		] as const) {
			const { server } = onMac(["ios", "--host", "cloud", ...flags, "--", "true"]);
			expect(await run(harness())).toBe(1);
			expect(said()).toContain(why);
			expect(server.calls).toEqual([]);
			ctx.cleanup();
		}
	});

	test("no credit for the Mac after a stopping one: the same --json error as for the first", async () => {
		const billingUrl = "https://app.warden.test/billing";
		const noCredit = { status: 402, body: { code: "CREDITS_EXHAUSTED", error: "no credit", billingUrl } };
		for (const before of [[], [macAcquired(200, "online")]]) {
			const { server } = onMac(["ios", "--host", "cloud", "--json", "--", "true"]);
			server.acquire = [...before, noCredit];
			ctx.exec = async () => relayRefuses();
			expect(await run(harness())).toBe(1);
			expect(JSON.parse(ctx.stdout.join("")).error).toEqual({
				code: "credits_exhausted",
				message: `The organization has no credit: ${billingUrl}`,
				billingUrl,
			});
			expect(acquires(server)).toHaveLength(before.length + 1);
			ctx.cleanup();
		}
	});
});
