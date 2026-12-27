import { afterEach, describe, expect, test } from "bun:test";
import type { ExecResult } from "@delacour/warden-core/exec";
import { getHost, listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import { expectContract } from "../contracts/contracts.testing";
import { type FakeServer, fakeServer } from "../remote/api.testing";
import { type TestContext, testContext } from "../testing";
import { claimCommand } from "./claim";
import { hostCommand } from "./host";

/** `warden claim <platform> --host cloud`: a fake API, a fake host warden and a clock only `sleep` moves. */

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const START = 1_000_000;

const CLAIMED = JSON.stringify({
	leases: [{ leaseId: "R1", platform: "ios", udid: "U1", name: "warden-iphone-1", action: "boot" }],
});

const cloud = (state: string, more: Record<string, unknown> = {}) => ({
	id: "h-cloud",
	name: "cloud-ios",
	status: state === "online" ? "online" : "pending",
	provider: "namespace",
	os: "darwin",
	arch: "arm64",
	managed: { state },
	version: "1.0.0",
	relayUrl: "wss://relay.warden.test",
	...more,
});

const acquired = (status: number, state: string, host: unknown = cloud(state)) => ({
	status,
	body: { host, instance: { state } },
});

type World = { ctx: TestContext; server: FakeServer; argvs: string[][]; slept: number[] };

function setup(argv: string[]): World {
	const server = fakeServer();
	const argvs: string[][] = [];
	const slept: number[] = [];
	let now = START;
	const ctx = testContext(argv, {
		fetch: server.fetch,
		now: () => now,
		sleep: async (ms) => {
			slept.push(ms);
			now += ms;
		},
		exec: async (cmd: readonly string[]): Promise<ExecResult> => {
			argvs.push([...cmd]);
			return { exitCode: 0, stdout: CLAIMED, stderr: "" };
		},
	});
	ctx.env = {
		...ctx.env,
		WARDEN_SESSION_ID: "s1",
		WARDEN_API_URL: "https://api.warden.test",
		WARDEN_TOKEN: server.token,
	};
	ctxs.push(ctx);
	return { ctx, server, argvs, slept };
}

const flagValue = (argv: readonly string[], flag: string) => argv[argv.indexOf(flag) + 1];
const failureOf = (ctx: TestContext) => {
	const doc = JSON.parse(ctx.stdout.join(""));
	expectContract("warden.failure", doc);
	return doc.error;
};

describe("claim --host cloud", () => {
	test("202 then online: progress per state, the claim on the runner, one JSON document", async () => {
		const { ctx, server, argvs, slept } = setup(["ios", "--host", "cloud", "--json"]);
		server.acquire = acquired(202, "requested");
		const states = ["requested", "creating", "creating", "booting", "online"];
		server.hostGet = (_id, nth) => cloud(states[nth - 1] ?? "online");
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(server.calls.find((c) => c.path === "/v1/runners/acquire")?.body).toEqual({ platform: "ios" });
		expect(slept).toEqual([2000, 2000, 2000, 2000]);
		expect(ctx.stderr.filter((l) => l.startsWith("cloud runner:"))).toEqual([
			"cloud runner: starting (requested)…",
			"cloud runner: starting (creating)…",
			"cloud runner: starting (booting)…",
		]);
		expect(flagValue(argvs[0] ?? [], "--host-id")).toBe("h-cloud");
		const doc = JSON.parse(ctx.stdout.join(""));
		expect(doc.udids).toEqual(["U1"]);
		expect(doc.leases[0]).toMatchObject({ host: "cloud-ios", remoteLeaseId: "R1" });
		expect(getHost(ctx.db, "cloud-ios")?.managed).toBe(true);
	});

	test("200 online: no waiting and no progress lines", async () => {
		const { ctx, server, slept } = setup(["ios", "--host", "cloud", "--json"]);
		server.acquire = acquired(200, "online");
		server.hosts = [cloud("online")];
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(slept).toEqual([]);
		expect(ctx.stderr.join("\n")).not.toContain("cloud runner:");
	});

	test("claim android asks for the android pool", async () => {
		const { ctx, server } = setup(["android", "--host", "cloud", "--json"]);
		server.acquire = acquired(200, "online", cloud("online", { os: "linux", arch: "x64" }));
		server.hosts = [cloud("online", { os: "linux", arch: "x64" })];
		await claimCommand.run(ctx);
		expect(server.calls.find((c) => c.path === "/v1/runners/acquire")?.body).toEqual({ platform: "android" });
		expect(getHost(ctx.db, "cloud-ios")).toBeDefined();
	});

	test("not online within 5 minutes: exit 1, CLOUD_RUNNER_TIMEOUT, no local lease or host", async () => {
		const { ctx, server, argvs, slept } = setup(["ios", "--host", "cloud", "--json"]);
		server.acquire = acquired(202, "creating");
		server.hosts = [cloud("creating")];
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(slept.reduce((a, b) => a + b, 0)).toBe(5 * 60_000);
		expect(failureOf(ctx)).toMatchObject({ code: "CLOUD_RUNNER_TIMEOUT" });
		expect(failureOf(ctx).message).toContain("creating");
		expect(ctx.db.listLeases()).toEqual([]);
		expect(listHosts(ctx.db)).toEqual([]);
		expect(argvs).toEqual([]);
	});

	test("--wait bounds the start", async () => {
		const { ctx, server, slept } = setup(["ios", "--host", "cloud", "--wait", "5s"]);
		server.acquire = acquired(202, "booting");
		server.hosts = [cloud("booting")];
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(slept).toEqual([2000, 2000, 1000]);
	});

	test("--no-wait on a starting runner fails at once and says it is starting", async () => {
		const { ctx, server, slept } = setup(["ios", "--host", "cloud", "--no-wait"]);
		server.acquire = acquired(202, "creating");
		server.hosts = [cloud("creating")];
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(slept).toEqual([]);
		expect(ctx.stderr.join("\n")).toContain("still starting (creating)");
	});

	test("429 POOL_AT_MAX with a host: queues on that runner", async () => {
		const { ctx, server, argvs } = setup(["ios", "--host", "cloud"]);
		server.acquire = {
			status: 429,
			body: { success: false, code: "POOL_AT_MAX", error: "full", ...acquired(429, "online").body },
		};
		server.hosts = [cloud("online")];
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(ctx.stderr.join("\n")).toContain("cloud runner: every cloud runner is busy; queueing on cloud-ios");
		expect(argvs).toHaveLength(1);
	});

	test("every error code has its own message and --json code", async () => {
		const url = "https://app.warden.test/billing";
		const cases: Array<[number, string, string[]]> = [
			[402, "PLAN_REQUIRED", ["paid plan", url]],
			[409, "NAMESPACE_NOT_CONNECTED", ["Namespace", "admin"]],
			[409, "NAMESPACE_TOKEN_INVALID", ["Namespace token", "admin"]],
			[409, "POOL_DISABLED", ["iOS", "turned off", "admin"]],
			[429, "POOL_AT_MAX", ["busy"]],
		];
		for (const [status, code, expected] of cases) {
			const { ctx, server, argvs } = setup(["ios", "--host", "cloud", "--json"]);
			server.acquire = {
				status,
				body: { success: false, code, error: "server words", ...(status === 402 ? { billingUrl: url } : {}) },
			};
			expect(await claimCommand.run(ctx)).toBe(1);
			const error = failureOf(ctx);
			expect(error.code).toBe(code);
			for (const text of expected) expect(error.message).toContain(text);
			expect(error.billingUrl).toBe(status === 402 ? url : undefined);
			expect(argvs).toEqual([]);
			expect(ctx.db.listLeases()).toEqual([]);
		}
	});

	test("a server without cloud runners says so", async () => {
		const { ctx } = setup(["ios", "--host", "cloud"]);
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("does not offer cloud runners");
	});

	test("not signed in: warden login", async () => {
		const { ctx } = setup(["ios", "--host", "cloud"]);
		ctx.env = { ...ctx.env, WARDEN_TOKEN: undefined };
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("run warden login");
	});

	test("a state, os or provider from a newer server: update warden, nothing claimed", async () => {
		const newer = [
			{ managed: { state: "hibernating" } },
			{ os: "plan9" },
			{ provider: "other" },
			{ managed: { state: "online" }, arch: "riscv" },
		];
		for (const more of newer) {
			const { ctx, server, argvs } = setup(["ios", "--host", "cloud"]);
			server.acquire = acquired(200, "online", cloud("online", more));
			server.hosts = [cloud("online", more)];
			expect(await claimCommand.run(ctx)).toBe(1);
			expect(ctx.stderr.join("\n")).toContain("update warden");
			expect(argvs).toEqual([]);
		}
	});

	test("an instance that failed ends the wait at once", async () => {
		const { ctx, server, slept } = setup(["ios", "--host", "cloud"]);
		server.acquire = acquired(202, "creating");
		server.hostGet = (_id, nth) => cloud(nth === 1 ? "creating" : "failed");
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(slept).toEqual([2000]);
		expect(ctx.stderr.join("\n")).toContain("failed to start");
	});

	test("a start that was given up says why, while the machine is still being stopped and after", async () => {
		const failure = { reason: "error", message: "Installing warden 0.22.0 on the runner failed (exit 56)" };
		for (const state of ["stopping", "failed"]) {
			const { ctx, server, argvs } = setup(["ios", "--host", "cloud"]);
			server.acquire = acquired(202, "creating");
			server.hostGet = () => cloud(state, { managed: { state, failure } });
			expect(await claimCommand.run(ctx)).toBe(1);
			const said = ctx.stderr.join("\n");
			expect(said).toContain("cloud-ios failed to start: Installing warden 0.22.0 on the runner failed (exit 56)");
			expect(said).not.toContain("run the claim again");
			expect(argvs).toEqual([]);
		}
	});

	test("a runner that never connected says so; a failure with no words points at the runners page", async () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ reason: "boot_timeout" }, "failed to start: the machine started but its runner never connected"],
			[{ reason: "error" }, "failed to start: see the runners page in the warden web app"],
			[{ reason: "meteor" }, "failed to start: see the runners page in the warden web app"],
		];
		for (const [failure, words] of cases) {
			const { ctx, server } = setup(["ios", "--host", "cloud"]);
			server.acquire = acquired(202, "creating");
			server.hostGet = () => cloud("stopping", { managed: { state: "stopping", failure } });
			expect(await claimCommand.run(ctx)).toBe(1);
			expect(ctx.stderr.join("\n")).toContain(words);
		}
	});

	test("a runner that was stopped, not given up, still says to claim again", async () => {
		const { ctx, server } = setup(["ios", "--host", "cloud"]);
		server.acquire = acquired(202, "creating");
		server.hostGet = () => cloud("stopping");
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("is stopping: run the claim again");
	});

	test("an iOS claim never lands on a Linux runner, an Android claim never on a cloud Mac", async () => {
		const cases: Array<[string, string]> = [
			["ios", "linux"],
			["android", "darwin"],
		];
		for (const [platform, os] of cases) {
			const { ctx, server, argvs } = setup([platform, "--host", "cloud"]);
			server.acquire = acquired(200, "online", cloud("online", { os }));
			server.hosts = [cloud("online", { os })];
			expect(await claimCommand.run(ctx)).toBe(1);
			expect(argvs).toEqual([]);
			expect(listHosts(ctx.db)).toEqual([]);
		}
	});

	test("a blip while polling is retried", async () => {
		const { ctx, server } = setup(["ios", "--host", "cloud"]);
		server.acquire = acquired(202, "booting");
		server.hostGet = (_id, nth) => (nth === 1 ? new Response("bad gateway", { status: 502 }) : cloud("online"));
		expect(await claimCommand.run(ctx)).toBe(0);
	});

	test("a stale record of a rotated runner is replaced, its old end with it", async () => {
		const { ctx, server, argvs } = setup(["ios", "--host", "cloud", "--json"]);
		putHost(ctx.db, {
			name: "cloud-ios",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "https://api.warden.test", hostId: "h-old", relayUrl: "wss://old.warden.test" },
			managed: true,
			expiresAt: START - 1,
			addedAt: 1,
		});
		server.acquire = acquired(200, "online");
		server.hosts = [cloud("online")];
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(flagValue(argvs[0] ?? [], "--host-id")).toBe("h-cloud");
		expect(listHosts(ctx.db).map((h) => h.name)).toEqual(["cloud-ios"]);
		expect(getHost(ctx.db, "cloud-ios")?.expiresAt).toBeUndefined();
	});

	test("a host of your own called cloud keeps its meaning", async () => {
		const { ctx, server, argvs } = setup(["ios", "--host", "cloud"]);
		putHost(ctx.db, { name: "cloud", ssh: { hostname: "cloud.tail" }, addedAt: 1 });
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(argvs[0]?.[0]).toBe("ssh");
		expect(server.calls).toEqual([]);
		expect(ctx.stderr.join("\n")).toContain("warden host rm cloud");
	});
});

describe("claim --host <name> of a cloud runner", () => {
	const pinned = {
		name: "cloud-ios",
		ssh: { hostname: "relay" },
		relay: { apiUrl: "https://api.warden.test", hostId: "h-cloud", relayUrl: "wss://old.warden.test" },
		managed: true as const,
		expiresAt: START - 1,
		addedAt: 1,
	};

	test("is re-read from the API, not trusted from the local record", async () => {
		const { ctx, server, argvs } = setup(["ios", "--host", "cloud-ios"]);
		putHost(ctx.db, pinned);
		server.hosts = [cloud("online")];
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(flagValue(argvs[0] ?? [], "--relay-url")).toBe("wss://relay.warden.test");
	});

	test("that is draining is refused, pointing at --host cloud", async () => {
		const { ctx, server, argvs } = setup(["ios", "--host", "cloud-ios"]);
		putHost(ctx.db, pinned);
		server.hosts = [cloud("draining", { status: "online" })];
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("draining");
		expect(ctx.stderr.join("\n")).toContain("--host cloud");
		expect(argvs).toEqual([]);
	});

	test("auto re-reads a pinned cloud runner too", async () => {
		const { ctx, server } = setup(["ios", "--host", "auto"]);
		putHost(ctx.db, pinned);
		server.hosts = [cloud("online")];
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(getHost(ctx.db, "cloud-ios")?.expiresAt).toBeUndefined();
		expect(server.calls.some((c) => c.path === "/v1/runners/acquire")).toBe(false);
	});
});

describe("claim --host <name> refusals and pins", () => {
	test("a refused runner is refused again: nothing was recorded", async () => {
		const { ctx, server, argvs } = setup(["ios", "--host", "tux"]);
		server.hosts = [cloud("online", { name: "tux", provider: "self_hosted", managed: undefined, os: "linux" })];
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.filter((l) => l.includes("iOS simulators need a Mac"))).toHaveLength(2);
		expect(getHost(ctx.db, "tux")).toBeUndefined();
		expect(argvs).toEqual([]);
	});

	test("a cloud runner is re-read under the organization its record was made with", async () => {
		const { ctx, server } = setup(["ios", "--host", "cloud-ios"]);
		putHost(ctx.db, {
			name: "cloud-ios",
			ssh: { hostname: "relay" },
			relay: {
				apiUrl: "https://api.warden.test",
				hostId: "h-cloud",
				relayUrl: "wss://relay.warden.test",
				organization: "o2",
			},
			managed: true,
			addedAt: 1,
		});
		server.hosts = [cloud("online")];
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(server.calls.find((c) => c.path === "/v1/hosts")?.organization).toBe("o2");
		expect(getHost(ctx.db, "cloud-ios")?.relay?.organization).toBe("o2");
	});

	test("only claim starts a cloud runner: host doctor and e2e's resolver refuse the name", async () => {
		const { hostForCommand } = await import("../hosts/remote");
		const { ctx, server } = setup(["doctor", "cloud"]);
		expect(await hostForCommand(ctx, "e2e", "cloud", "ios")).toEqual({ ok: false, code: 15 });
		expect(await hostCommand.run(ctx)).toBe(15);
		expect(ctx.stderr.join("\n")).toContain("only warden claim --host cloud");
		expect(server.calls).toEqual([]);
	});
});
