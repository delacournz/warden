import { afterEach, describe, expect, test } from "bun:test";
import { getHost, type HostRecord, putHost } from "@delacour/warden-core/hosts/registry";
import { type FakeServer, fakeServer } from "../remote/api.testing";
import { fakeExec, type TestContext, testContext } from "../testing";
import { relayFailureLine } from "./relay-dial";
import {
	hostArch,
	isRetryableHostFailure,
	lookupHost,
	reportHostFailure,
	resolveAutoHost,
	resolveHost,
	runOnHost,
} from "./remote";
import { adoptReplacement } from "./runner-replaced";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

const RUNNER = {
	id: "h-mini",
	name: "mini",
	status: "online",
	policy: { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false },
	version: "1.0.0",
	relayUrl: "wss://relay.warden.test",
};

function setup(
	hosts: unknown[] = [RUNNER],
	opts: { signedIn?: boolean } = {}
): { ctx: TestContext; server: FakeServer } {
	const server = fakeServer();
	server.hosts = hosts;
	const c = testContext([], { fetch: server.fetch });
	c.env = {
		...c.env,
		WARDEN_API_URL: "https://api.warden.test",
		...(opts.signedIn === false ? {} : { WARDEN_TOKEN: server.token }),
	};
	ctx = c;
	return { ctx: c, server };
}

const sshHost = (name: string): HostRecord => ({ name, ssh: { hostname: "10.0.0.2", user: "ci" }, addedAt: 1 });
const hostCalls = (server: FakeServer) => server.calls.filter((c) => c.path === "/v1/hosts").length;

describe("resolveHost: a name with no local record", () => {
	test("found among the organization's runners: recorded (relay URL included) and used; the next call is offline", async () => {
		const { ctx, server } = setup();
		const r = await resolveHost(ctx, "mini");
		expect(r.success).toBe(true);
		if (!r.success) return;
		expect(r.data.host.relay).toEqual({
			apiUrl: "https://api.warden.test",
			hostId: "h-mini",
			runner: "mini",
			relayUrl: "wss://relay.warden.test",
		});
		expect(getHost(ctx.store(), "mini")?.relay?.hostId).toBe("h-mini");
		const again = await resolveHost(ctx, "mini");
		expect(again.success).toBe(true);
		expect(hostCalls(server)).toBe(1);
	});

	test("a Tailscale-only runner is recorded as one, and --host auto keeps that up to date both ways", async () => {
		const { ctx, server } = setup([{ ...RUNNER, network: "tailnet" }]);
		const network = () => getHost(ctx.store(), "mini")?.relay?.network;
		expect((await resolveHost(ctx, "mini")).success).toBe(true);
		expect(network()).toBe("tailnet");
		server.hosts = [{ ...RUNNER, network: "any" }];
		expect((await resolveAutoHost(ctx, "ios")).success).toBe(true);
		expect(network()).toBeUndefined();
		server.hosts = [{ ...RUNNER, network: "tailnet" }];
		const auto = await resolveAutoHost(ctx, "ios");
		expect(auto.success && auto.data.host.relay?.network).toBe("tailnet");
	});

	test("a local ssh host of the same name wins, signed in, with no API call (host ls shows both)", async () => {
		const { ctx, server } = setup();
		putHost(ctx.store(), sshHost("mini"));
		const r = await resolveHost(ctx, "mini");
		expect(r.success && r.data.host.ssh.hostname).toBe("10.0.0.2");
		expect(r.success && r.data.note).toBeUndefined();
		expect(server.calls).toEqual([]);
	});

	test("a local ssh host, logged out: used with no API call and no note", async () => {
		const { ctx, server } = setup([RUNNER], { signedIn: false });
		putHost(ctx.store(), sshHost("mini"));
		const r = await resolveHost(ctx, "mini");
		expect(r.success && r.data.note).toBeUndefined();
		expect(hostCalls(server)).toBe(0);
	});

	test("not found: HOST_UNKNOWN listing the runners the member can use; nothing recorded", async () => {
		const { ctx } = setup([RUNNER, { ...RUNNER, id: "h2", name: "studio", status: "paused" }]);
		const r = await resolveHost(ctx, "minni");
		expect(r.success).toBe(false);
		if (r.success) return;
		expect(r.error).toStartWith("HOST_UNKNOWN: ");
		expect(r.error).toContain("mini (online), studio (paused)");
		expect(getHost(ctx.store(), "minni")).toBeUndefined();
	});

	test("not signed in: the warden login message", async () => {
		const { ctx } = setup([RUNNER], { signedIn: false });
		const r = await resolveHost(ctx, "mini");
		expect(!r.success && r.error).toContain("run warden login");
		expect(!r.success && r.error).toStartWith("HOST_UNKNOWN: ");
	});

	test("a runner whose relay URL is not wss:// is refused and not recorded", async () => {
		const { ctx } = setup([{ ...RUNNER, relayUrl: "http://relay.warden.test" }]);
		const r = await resolveHost(ctx, "mini");
		expect(!r.success && r.error).toContain("relay address is not usable");
		expect(getHost(ctx.store(), "mini")).toBeUndefined();
	});
});

describe("resolveAutoHost", () => {
	test("records and returns the best runner", async () => {
		const { ctx } = setup([
			{ ...RUNNER, id: "h-off", name: "off", status: "offline" },
			{ ...RUNNER, id: "h-on", name: "on" },
		]);
		const r = await resolveAutoHost(ctx, "ios");
		expect(r.success && r.data.host.name).toBe("on");
		expect(getHost(ctx.store(), "on")?.relay?.hostId).toBe("h-on");
	});

	test("a picked runner whose name a local ssh host holds is recorded beside it, not over it", async () => {
		const { ctx } = setup();
		putHost(ctx.store(), sshHost("mini"));
		const r = await resolveAutoHost(ctx, "ios");
		expect(r.success && r.data.host.name).toBe("mini.relay");
		expect(getHost(ctx.store(), "mini")?.relay).toBeUndefined();
	});

	test("a pin to this runner is reused (version kept); a pin to another runner under its name is never replaced", async () => {
		const { ctx } = setup();
		const other: HostRecord = {
			name: "mini",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "https://api.warden.test", hostId: "h-other" },
			version: "0.9.0",
			addedAt: 1,
		};
		putHost(ctx.store(), other);
		const r = await resolveAutoHost(ctx, "ios");
		expect(r.success && r.data.host.name).toBe("mini.relay");
		expect(getHost(ctx.store(), "mini")).toEqual(other);

		putHost(ctx.store(), {
			name: "ci",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "https://api.warden.test", hostId: "h-mini" },
			version: "1.0.0",
			addedAt: 2,
		});
		ctx.store().db.query("DELETE FROM hosts WHERE name = ?").run("mini.relay");
		const again = await resolveAutoHost(ctx, "ios");
		expect(again.success && again.data.host.name).toBe("ci");
		expect(getHost(ctx.store(), "ci")).toMatchObject({
			version: "1.0.0",
			relay: { hostId: "h-mini", relayUrl: "wss://relay.warden.test" },
		});
	});

	test("nothing usable: NO_CAPACITY's exit with one reason per runner", async () => {
		const { ctx } = setup([
			{ ...RUNNER, name: "off", status: "offline" },
			{ ...RUNNER, name: "held", status: "paused" },
		]);
		const r = await resolveAutoHost(ctx, "ios");
		expect(r.success).toBe(false);
		if (r.success) return;
		expect(r.error.code).toBe("NO_CAPACITY");
		expect(r.error.message).toBe(
			"no runner can take an ios device now: off: offline; held: paused by an organization admin"
		);
	});

	test("no runners at all, and not signed in", async () => {
		const { ctx } = setup([]);
		const none = await resolveAutoHost(ctx, "ios");
		expect(!none.success && none.error).toMatchObject({
			code: "NO_CAPACITY",
			message: expect.stringContaining("no runners you can use"),
		});
		ctx.env = { ...ctx.env, WARDEN_TOKEN: undefined };
		const out = await resolveAutoHost(ctx, "ios");
		expect(!out.success && out.error).toMatchObject({
			code: "HOST_UNKNOWN",
			message: expect.stringContaining("run warden login"),
		});
	});
});

describe("relay failures from a relayed host", () => {
	const relayed: HostRecord = {
		name: "mini",
		ssh: { hostname: "relay" },
		relay: { apiUrl: "https://api.warden.test", hostId: "h-mini", relayUrl: "wss://relay.warden.test" },
		addedAt: 1,
	};
	const run = async (stderr: string, exitCode = 255) => {
		const c = testContext([], { exec: async () => ({ exitCode, stdout: "", stderr }) });
		ctx = c;
		return { c, r: await runOnHost(c, relayed, ["version", "--json"]) };
	};
	const cases: Array<[Parameters<typeof relayFailureLine>[0], string, number, boolean]> = [
		[{ kind: "session" }, "your session has expired: run warden login", 13, false],
		[{ kind: "no-access" }, "no such runner, or you do not have access", 15, false],
		[
			{ kind: "stale-record", name: "mini", sameName: "one" },
			"the runner this host record points to is gone (removed, or you no longer have access), and another runner is now called mini: to use that one, run warden host rm mini, then try again",
			15,
			false,
		],
		[{ kind: "offline" }, "the runner is offline", 12, false],
		[{ kind: "paused" }, "the runner is paused by an organization admin", 12, false],
		[
			{ kind: "relay", message: "you have 8 channels open on this host" },
			"the relay: you have 8 channels open",
			12,
			false,
		],
		[{ kind: "unreachable", where: "relay.warden.test" }, "cannot reach the relay", 12, true],
		[{ kind: "closed", code: 1006 }, "the relay closed the connection before the command ended", 12, false],
		[{ kind: "direct-only" }, "the runner now only accepts connections over Tailscale", 12, false],
		[{ kind: "tailnet-down" }, "Tailscale is not connected on this computer", 12, false],
		[
			{ kind: "tailnet-off" },
			"the runner only accepts connections over Tailscale and has reported no Tailscale address: check that Tailscale is connected on that Mac and that it runs the latest warden",
			12,
			false,
		],
		[{ kind: "tailnet-unreachable", port: 47_600 }, "cannot reach the runner over Tailscale", 12, false],
		[{ kind: "bad-direct-url" }, "the runner's Tailscale address is not usable", 12, false],
		[{ kind: "ticket", why: "rate limited" }, "warden's API gave no ticket for the runner (rate limited)", 12, true],
		[{ kind: "runner", message: "this runner is busy" }, "the runner: this runner is busy", 12, false],
	];
	for (const [failure, copy, exit, retry] of cases) {
		test(`${failure.kind}: fixed copy, exit ${exit}, ${retry ? "" : "not "}retried`, async () => {
			const { c, r } = await run(relayFailureLine(failure));
			expect(r.success).toBe(false);
			if (r.success) return;
			expect(isRetryableHostFailure(r.error)).toBe(retry);
			expect(reportHostFailure(c, "claim", r.error)).toBe(exit);
			const printed = c.stderr.join("\n");
			expect(printed).toContain(`mini: ${copy}`);
			expect(printed).not.toContain("relay[");
			expect(printed).not.toContain("host setup");
		});
	}

	test("the host's own refusal (stderr + exit 2) passes through unchanged, exit 2", async () => {
		const line = "warden host uplink: too many open channels for you on this host (8)";
		const c = testContext([], { exec: async () => ({ exitCode: 2, stdout: "", stderr: `${line}\n` }) });
		ctx = c;
		const { wardenJson } = await import("./remote");
		const r = await wardenJson(c, relayed, ["claim", "ios", "--json"], { passRefusal: true });
		expect(r.success).toBe(false);
		if (r.success) return;
		expect(reportHostFailure(c, "claim", r.error)).toBe(2);
		expect(c.stderr).toEqual([line]);
		const plain = await wardenJson(c, relayed, ["doctor", "--json"]);
		expect(!plain.success && plain.error).not.toContain("HOST_REFUSED");
	});

	test("the message itself is clean: any caller (not only claim) prints the copy, never a marker", async () => {
		const { r } = await run(relayFailureLine({ kind: "paused" }));
		expect(!r.success && r.error).toBe(
			"HOST_UNREACHABLE: mini: the runner is paused by an organization admin: ask them to resume it, or pick another with warden host ls"
		);
	});
});

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const mac: HostRecord = { name: "mac", ssh: { hostname: "mac" }, addedAt: 1 };

function context(stdout: string, exitCode = 0): { ctx: TestContext; calls: string[][] } {
	const calls: string[][] = [];
	const ctx = testContext([], { exec: fakeExec([["ssh", { stdout, exitCode }]], calls) });
	ctxs.push(ctx);
	return { ctx, calls };
}

describe("a runner enrolled again while its output was captured", () => {
	const relay = { apiUrl: "https://api.warden.test", hostId: "h-old", runner: "mini", organization: "org1" };
	const host: HostRecord = { name: "mini", ssh: { hostname: "relay" }, relay, addedAt: 1 };
	const line = "mini was enrolled again: using the new runner";
	const move = (c: TestContext) =>
		adoptReplacement(c.store(), relay, {
			organization: "org1",
			runners: [{ id: "h-mini", name: "mini", status: "online", relayUrl: RUNNER.relayUrl }],
		});
	const dialling = (env: Record<string, string> = {}) => {
		const c: TestContext = testContext([], {
			exec: async () => {
				move(c);
				return { exitCode: 0, stdout: "{}", stderr: "" };
			},
		});
		c.env = { ...c.env, ...env };
		putHost(c.store(), host);
		ctx = c;
		return c;
	};

	test("the command whose dial moved the host says so, on stderr", async () => {
		const c = dialling();
		expect((await runOnHost(c, host, ["warden", "ls"])).success).toBe(true);
		expect(c.stderr).toEqual([line]);
		expect(c.stdout).toEqual([]);
	});

	const nextCommands: [string, (c: TestContext) => Promise<unknown>][] = [
		["lookupHost", async (c) => lookupHost(c, "mini")],
		["resolveHost", (c) => resolveHost(c, "mini")],
	];
	test.each(nextCommands)("moved by a detached command: the next one says so (%s)", async (_, next) => {
		const c = dialling({ WARDEN_DETACHED: "1" });
		await runOnHost(c, host, ["warden", "heartbeat"]);
		await next(c);
		expect(c.stderr).toEqual([]);
		c.env = { ...c.env, WARDEN_DETACHED: undefined };
		await next(c);
		await next(c);
		expect(c.stderr).toEqual([line]);
	});
});

describe("hostArch", () => {
	test("reads `arch` from the host's `warden version --json`", async () => {
		const { ctx, calls } = context('{"channel":"release","version":"1.0.0","arch":"arm64"}\n');
		expect(await hostArch(ctx, mac)).toEqual({ success: true, data: "arm64" });
		expect(calls[0]?.slice(-3)).toEqual(["warden", "version", "--json"]);
	});

	test("a host that reports no arch is undefined, not an error", async () => {
		const { ctx } = context('{"version":"1.0.0"}');
		expect(await hostArch(ctx, mac)).toEqual({ success: true, data: undefined });
	});

	test("an ssh failure is an error", async () => {
		const { ctx } = context("", 255);
		expect((await hostArch(ctx, mac)).success).toBe(false);
	});
});
