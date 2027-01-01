import { afterEach, describe, expect, test } from "bun:test";
import type { ExecResult } from "@delacour/warden-core/exec";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { expectContract } from "../contracts/contracts.testing";
import { type FakeServer, fakeServer } from "../remote/api.testing";
import { scriptedUi, type TestContext, testContext } from "../testing";
import { claimCommand, routesToRunner } from "./claim";

/** `warden claim ios` with no `--host` on a machine that cannot run iOS simulators (Linux, WSL2, Windows). */

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const CLAIMED = JSON.stringify({
	leases: [{ leaseId: "R1", platform: "ios", udid: "U1", name: "warden-iphone-1", action: "boot" }],
});
const ADD_RUNNER = "https://app.warden.test/org/acme/settings/integrations?open=runners";

const runner = (name: string, more: Record<string, unknown> = {}) => ({
	id: `h-${name}`,
	name,
	status: "online",
	policy: { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false },
	version: "1.0.0",
	relayUrl: "wss://relay.warden.test",
	...more,
});

type Setup = {
	hosts?: unknown[];
	os?: NodeJS.Platform;
	signedIn?: boolean;
	/** answers for a person at a terminal; unset = no terminal */
	ui?: { confirm?: Array<boolean | undefined>; select?: Array<string | undefined> };
	server?: FakeServer;
};

function setup(argv: string[], opts: Setup = {}) {
	const server = opts.server ?? fakeServer();
	server.hosts = opts.hosts ?? [];
	const argvs: string[][] = [];
	const ui = scriptedUi(opts.ui ? { interactive: true, ...opts.ui } : {});
	const ctx = testContext(argv, {
		os: opts.os ?? "linux",
		ui,
		sleep: async () => {},
		fetch: server.fetch,
		exec: async (cmd: readonly string[]): Promise<ExecResult> => {
			argvs.push([...cmd]);
			if (cmd.includes("claim")) return { exitCode: 0, stdout: CLAIMED, stderr: "" };
			return { exitCode: 0, stdout: "", stderr: "" };
		},
	});
	ctx.env = {
		...ctx.env,
		WARDEN_SESSION_ID: "s1",
		WARDEN_API_URL: "https://api.warden.test",
		...(opts.signedIn === false ? {} : { WARDEN_TOKEN: server.token }),
	};
	ctxs.push(ctx);
	const dials = () => argvs.filter((a) => a.includes("__relay-dial"));
	const paths = () => server.calls.map((c) => `${c.method} ${c.path}`);
	const errText = () => ctx.stderr.join("\n");
	return { ctx, server, ui, argvs, dials, paths, errText };
}

describe("claim ios where iOS simulators cannot run", () => {
	test("signed in with an online runner: claims there with no flag", async () => {
		for (const os of ["linux", "win32"] as const) {
			const { ctx, dials, errText, paths } = setup(["ios", "--json"], { os, hosts: [runner("mini")] });
			expect(await claimCommand.run(ctx)).toBe(0);
			expect(paths()).toEqual(["GET /v1/hosts"]);
			expect(dials()[0]?.join(" ")).toContain("h-mini");
			expect(JSON.parse(ctx.stdout.join("")).leases[0]).toMatchObject({ host: "mini", remoteLeaseId: "R1" });
			expect(errText()).toContain("using your organization's runner mini");
		}
	});

	test("--view needs no --host, and keeps --host's own rules", async () => {
		const { ctx, errText, dials } = setup(["ios", "--view", "--json"], { hosts: [runner("mini")] });
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(errText()).toContain("drop --json");
		expect(errText()).not.toContain("--view needs");
		expect(dials()).toEqual([]);
	});

	test("runners exist but none can take it: why for each, no setup steps, exit 7", async () => {
		const { ctx, errText, ui } = setup(["ios"], { hosts: [runner("gone", { status: "offline" })], ui: {} });
		expect(await claimCommand.run(ctx)).toBe(7);
		expect(errText()).toContain("gone: offline");
		expect(ui.events.filter((e) => e.startsWith("select"))).toEqual([]);
	});
});

describe("a repeated idempotency key", () => {
	const stat = (units: number) => ({
		enforced: true,
		host: { totalMemGb: 32, perfCores: 8, effCores: 4 },
		budget: { memMb: 20000, cpu: 4.8, maxUnits: null },
		usage: { memMb: 1000, units, ios: { booted: 0 }, android: { booted: 0 } },
		pressure: "normal",
		blocked: { ios: null, android: null },
		queue: { depth: 0, byReason: {} },
		measured: { memUsedPct: 40, cpuUsedPct: 10 },
		activeOwners: 0,
	});
	const ranked = (mini: number, studio: number) => [
		runner("mini", { capacity: stat(mini) }),
		runner("studio", { capacity: stat(studio) }),
	];
	const hostOf = (ctx: TestContext) => JSON.parse(ctx.stdout.splice(0).join("")).leases[0].host;

	test("goes back to the runner that holds its lease, however the runners rank now", async () => {
		for (const argv of [
			["ios", "--json", "--idempotency-key", "k1"],
			["ios", "--host", "auto", "--json", "--idempotency-key", "k1"],
		]) {
			const s = setup(argv, { hosts: ranked(0, 4) });
			expect(await claimCommand.run(s.ctx)).toBe(0);
			expect(hostOf(s.ctx)).toBe("mini");
			s.server.hosts = ranked(4, 0);
			expect(await claimCommand.run(s.ctx)).toBe(0);
			expect(hostOf(s.ctx)).toBe("mini");
			expect(s.ctx.db.listLeases()).toHaveLength(1);
		}
	});

	test("picks again once the lease is gone or stale, for another key, and for another owner", async () => {
		const first = () => setup(["ios", "--json", "--idempotency-key", "k1"], { hosts: ranked(0, 4) });
		const released = first();
		expect(await claimCommand.run(released.ctx)).toBe(0);
		released.ctx.db.deleteLeases(released.ctx.db.listLeases().map((l) => l.id));
		const stale = first();
		expect(await claimCommand.run(stale.ctx)).toBe(0);
		stale.ctx.now = () => 1_000_000 + 24 * 60 * 60_000;
		const otherKey = first();
		expect(await claimCommand.run(otherKey.ctx)).toBe(0);
		otherKey.ctx.argv = ["ios", "--json", "--idempotency-key", "k2"];
		const otherOwner = first();
		expect(await claimCommand.run(otherOwner.ctx)).toBe(0);
		otherOwner.ctx.env = { ...otherOwner.ctx.env, WARDEN_SESSION_ID: "s2" };
		for (const s of [released, stale, otherKey, otherOwner]) {
			s.server.hosts = ranked(4, 0);
			const before = s.dials().length;
			await claimCommand.run(s.ctx);
			expect(s.dials()[before]?.join(" ")).toContain("h-studio");
		}
	});

	test("a key used on a runner is not taken for a claim on this machine", async () => {
		const s = setup(["ios", "--json", "--idempotency-key", "k1"], { hosts: [runner("mini")] });
		expect(await claimCommand.run(s.ctx)).toBe(0);
		const owner = { kind: "agent", sessionId: "s1", cwd: "" } as const;
		const { ownerKey } = await import("@delacour/warden-core/store");
		expect(s.ctx.db.getClaimKey(ownerKey(owner), "k1")).toBeUndefined();
	});
});

describe("claims that are never routed", () => {
	test("a Mac claims its own simulators: no API call", async () => {
		const { ctx, paths, dials } = setup(["ios", "--no-wait"], { os: "darwin", hosts: [runner("mini")] });
		await claimCommand.run(ctx);
		expect(paths()).toEqual([]);
		expect(dials()).toEqual([]);
	});

	test("android stays local on Linux", async () => {
		const { ctx, paths, dials } = setup(["android", "--no-wait"], { hosts: [runner("mini")] });
		await claimCommand.run(ctx);
		expect(paths()).toEqual([]);
		expect(dials()).toEqual([]);
	});

	test("a named phone is not a simulator", async () => {
		const { ctx, paths } = setup(["ios", "--udid", "PHONE", "--no-wait"], { hosts: [runner("mini")] });
		await claimCommand.run(ctx);
		expect(paths()).toEqual([]);
	});

	test("a claim another machine sent here is not sent on", async () => {
		const { ctx } = setup(["ios"]);
		const relayed = { kind: "host", machineId: "m1", user: "dev" } as const;
		expect(routesToRunner(ctx, "ios", relayed, {})).toBe(false);
		expect(routesToRunner(ctx, "ios", { kind: "agent", sessionId: "s1", cwd: "" }, {})).toBe(true);
	});

	test("--host <name> and --remote mean what they say", async () => {
		const named = setup(["ios", "--host", "studio", "--json"], { hosts: [runner("mini"), runner("studio")] });
		expect(await claimCommand.run(named.ctx)).toBe(0);
		expect(named.dials()[0]?.join(" ")).toContain("h-studio");
		const remote = setup(["ios", "--remote", "--json"], { hosts: [runner("mini", { status: "offline" })] });
		expect(await claimCommand.run(remote.ctx)).toBe(0);
		expect(remote.dials()).toEqual([]);
		expect(remote.server.devices.size).toBe(1);
	});
});

describe("a host that is not a Mac", () => {
	test("refuses an iOS simulator another machine asked it for, before anything runs", async () => {
		const { ctx, argvs, errText } = setup(["ios", "--json"]);
		ctx.env.WARDEN_HOST_OWNER = JSON.stringify({ kind: "host", machineId: "m1", user: "dev" });
		expect(await claimCommand.run(ctx)).toBe(7);
		const { error } = JSON.parse(ctx.stdout.join(""));
		expect(error).toMatchObject({ code: "NO_CAPACITY", capacityReason: "no-runner" });
		expect(error.hint).toContain("use another runner");
		expect(error.hint).not.toContain("retry");
		expect(errText()).toContain("runs Android emulators only");
		expect(argvs).toEqual([]);
	});

	test("a Warden Mac on the list is not a runner somebody enrolled: the ways to get a Mac are still offered", async () => {
		const stopped = runner("warden-mac", { status: "offline", provider: "managed", managed: { state: "stopped" } });
		for (const hosts of [[stopped], [stopped, runner("box", { os: "linux" })]]) {
			const { ctx } = setup(["ios", "--json"], { hosts });
			expect(await claimCommand.run(ctx)).toBe(7);
			expect(JSON.parse(ctx.stdout.join("")).error.hint).toContain(ADD_RUNNER);
		}
	});

	test("an organization with only Linux runners has no runner for iOS: the ways to get a Mac are offered", async () => {
		const { ctx, dials } = setup(["ios", "--json"], { hosts: [runner("box", { os: "linux" })] });
		expect(await claimCommand.run(ctx)).toBe(7);
		expect(JSON.parse(ctx.stdout.join("")).error.hint).toContain(ADD_RUNNER);
		expect(dials()).toEqual([]);
	});
});

describe("no runner set up", () => {
	test("no terminal: NO_CAPACITY naming both ways on, and nothing is rented", async () => {
		const { ctx, server } = setup(["ios", "--json"]);
		expect(await claimCommand.run(ctx)).toBe(7);
		const doc = JSON.parse(ctx.stdout.join(""));
		expectContract("warden.failure", doc);
		expect(doc.error).toMatchObject({ code: "NO_CAPACITY", capacityReason: "no-runner" });
		expect(doc.error.message).toContain("no runners you can use");
		expect(doc.error.hint).toContain(ADD_RUNNER);
		expect(doc.error.hint).toContain("--remote");
		expect(server.devices.size).toBe(0);
	});

	test("--json at a terminal never asks", async () => {
		const { ctx, ui } = setup(["ios", "--json"], { ui: { select: ["remote"] } });
		expect(await claimCommand.run(ctx)).toBe(7);
		expect(ui.events.filter((e) => e.startsWith("select"))).toEqual([]);
	});

	test("set up a Mac: opens the page, says the steps, waits for the runner and finishes the claim", async () => {
		const s = setup(["ios"], { ui: { select: ["setup"] } });
		let polls = 0;
		s.ctx.sleep = async () => {
			polls++;
			if (polls === 1) s.server.hosts = [runner("mini", { status: "pending" })];
			if (polls === 2) s.server.hosts = [runner("mini")];
		};
		expect(await claimCommand.run(s.ctx)).toBe(0);
		expect(s.argvs.some((a) => a.includes(ADD_RUNNER))).toBe(true);
		expect(s.errText()).toContain("npm i -g @delacour/warden && warden host enroll");
		expect(s.errText()).toContain("owner or admin");
		expect(polls).toBe(2);
		expect(s.dials()[0]?.join(" ")).toContain("h-mini");
	});

	test("set up a Mac: the enroll command names an API that is not the default", async () => {
		const enroll = async (api: string) => {
			const s = setup(["ios"], { ui: { select: ["setup"] } });
			s.ctx.env = { ...s.ctx.env, WARDEN_API_URL: api };
			s.ctx.sleep = async () => {
				s.server.hosts = [runner("mini")];
			};
			expect(await claimCommand.run(s.ctx)).toBe(0);
			return s.errText();
		};
		expect(await enroll("https://api.staging.warden.test")).toContain(
			"warden host enroll --api https://api.staging.warden.test"
		);
		expect(await enroll("https://api.warden.co.nz")).not.toContain("--api");
	});

	test("set up a Mac: says why it still waits, and why it gave up", async () => {
		const s = setup(["ios"], { ui: { select: ["setup"] } });
		let now = 1_000_000;
		s.ctx.now = () => now;
		s.ctx.sleep = async (ms) => {
			now += ms * 60;
			s.server.hosts = [runner("mini", { status: "paused" })];
		};
		expect(await claimCommand.run(s.ctx)).toBe(7);
		const why = "mini: paused by an organization admin";
		expect(s.ui.events.filter((e) => e.startsWith("spin:") && e.includes(why))).toHaveLength(1);
		expect(s.errText()).toContain(why);
	});

	test("set up a Mac: a Tailscale only runner is waited for until it can be reached", async () => {
		const s = setup(["ios"], { ui: { select: ["setup"] } });
		const states = ["update_required", "no_address", "ready"];
		let polls = 0;
		s.ctx.sleep = async () => {
			expect(s.dials()).toEqual([]);
			s.server.hosts = [runner("mini", { network: "tailnet", direct: states[polls++] })];
		};
		expect(await claimCommand.run(s.ctx)).toBe(0);
		expect(polls).toBe(3);
		expect(
			s.ui.events.some((e) => e.startsWith("spin:") && e.includes("mini: has reported no Tailscale address"))
		).toBe(true);
		expect(s.dials()[0]?.join(" ")).toContain("h-mini");
	});

	test("set up a Mac: a session that ends stops the wait at once", async () => {
		const s = setup(["ios"], { ui: { select: ["setup"] } });
		let polls = 0;
		s.ctx.sleep = async () => {
			polls++;
			if (polls > 5) throw new Error("still waiting");
			s.server.token = "another";
		};
		expect(await claimCommand.run(s.ctx)).toBe(15);
		expect(polls).toBe(1);
		expect(s.errText()).toContain("warden login");
	});

	test("more than one device: renting, which takes one, is neither offered nor hinted", async () => {
		const asked = setup(["ios", "--count", "2"], { ui: { select: ["remote"] } });
		expect(await claimCommand.run(asked.ctx)).toBe(1);
		expect(asked.ui.events).toContain("cancelled: Aborted.");
		const silent = setup(["ios", "--count", "2", "--json"]);
		expect(await claimCommand.run(silent.ctx)).toBe(7);
		expect(JSON.parse(silent.ctx.stdout.join("")).error.hint).not.toContain("--remote");
	});

	test("set up a Mac: a dropped poll is tried again", async () => {
		const s = setup(["ios"], { ui: { select: ["setup"] } });
		const real = s.server.fetch;
		let down = false;
		s.ctx.fetch = async (input, init) => {
			if (down) {
				down = false;
				s.server.hosts = [runner("mini")];
				throw new Error("offline");
			}
			return real(input, init);
		};
		s.ctx.sleep = async () => {
			if (s.server.hosts.length === 0) down = true;
		};
		expect(await claimCommand.run(s.ctx)).toBe(0);
	});

	test("set up a Mac: gives up in time, saying the same claim works later", async () => {
		const s = setup(["ios"], { ui: { select: ["setup"] } });
		let now = 1_000_000;
		s.ctx.now = () => now;
		s.ctx.sleep = async (ms) => {
			now += ms * 60;
		};
		expect(await claimCommand.run(s.ctx)).toBe(7);
		expect(s.errText()).toContain("warden claim ios");
	});

	test("rent a hosted one: only after it is picked, with the price shown", async () => {
		const s = setup(["ios"], { ui: { select: ["remote"] } });
		const { select } = s.ui;
		let offered = "";
		s.ui.select = (message, choices) => {
			offered = JSON.stringify(choices);
			expect(s.server.devices.size).toBe(0);
			return select(message, choices);
		};
		expect(await claimCommand.run(s.ctx)).toBe(0);
		expect(offered).toContain("$0.20/min from Acme's $1.60 credit");
		expect(s.server.devices.size).toBe(1);
	});

	test("a Mac already added over ssh is offered, and named in the hint without a terminal", async () => {
		const desk = { name: "desk", ssh: { hostname: "desk.lan" }, addedAt: 1 };
		const asked = setup(["ios"], { ui: { select: ["host:desk"] } });
		putHost(asked.ctx.db, desk);
		expect(await claimCommand.run(asked.ctx)).toBe(0);
		expect(asked.argvs.some((a) => a[0] === "ssh" && a.includes("claim"))).toBe(true);
		const silent = setup(["ios", "--json"]);
		putHost(silent.ctx.db, desk);
		expect(await claimCommand.run(silent.ctx)).toBe(7);
		expect(JSON.parse(silent.ctx.stdout.join("")).error.hint).toContain("warden claim ios --host desk");
	});

	test("cancelled: exit 1, nothing rented", async () => {
		const s = setup(["ios"], { ui: { select: [undefined] } });
		expect(await claimCommand.run(s.ctx)).toBe(1);
		expect(s.server.devices.size).toBe(0);
	});

	test("hosted devices are offered only when the organization can start one", async () => {
		const server = fakeServer({
			me: {
				user: { id: "u1", email: "dev@acme.test" },
				organization: { id: "o1", name: "Acme", slug: "acme" },
				remote: null,
			},
		});
		const s = setup(["ios"], { server, ui: { select: ["remote"] } });
		expect(await claimCommand.run(s.ctx)).toBe(1);
		expect(s.server.devices.size).toBe(0);
	});
});

describe("signed in, but the runners cannot be read", () => {
	test("no organization yet: says to create one, not to sign in again", async () => {
		const s = setup(["ios", "--json"], {
			server: fakeServer({ me: { user: { id: "u1", email: "dev@acme.test" }, organization: null, remote: null } }),
		});
		const real = s.server.fetch;
		s.ctx.fetch = async (input, init) =>
			new URL(input).pathname === "/v1/hosts"
				? new Response(JSON.stringify({ success: false, error: "No organization" }), { status: 403 })
				: real(input, init);
		expect(await claimCommand.run(s.ctx)).toBe(15);
		const doc = JSON.parse(s.ctx.stdout.join(""));
		expectContract("warden.failure", doc);
		expect(doc.error.hint).toContain("warden org create");
		expect(doc.error.hint).not.toContain("warden login");
	});

	test("a login that cannot be read is named, with no flag the person never typed", async () => {
		const s = setup(["ios"], { signedIn: false });
		await Bun.write(`${s.ctx.env.WARDEN_HOME}/auth.json`, "{not json");
		expect(await claimCommand.run(s.ctx)).toBe(15);
		expect(s.errText()).toContain("auth.json");
		expect(s.errText()).not.toContain("--host auto");
	});
});

describe("not signed in", () => {
	test("no terminal: exit 15, says to sign in", async () => {
		const { ctx } = setup(["ios", "--json"], { signedIn: false, hosts: [runner("mini")] });
		expect(await claimCommand.run(ctx)).toBe(15);
		const doc = JSON.parse(ctx.stdout.join(""));
		expectContract("warden.failure", doc);
		expect(doc.error).toMatchObject({ code: "HOST_UNKNOWN", hint: expect.stringContaining("warden login") });
		expect(doc.error.message).not.toContain("--host auto");
	});

	test("a Mac already added over ssh is named", async () => {
		const { ctx, errText } = setup(["ios"], { signedIn: false });
		putHost(ctx.db, { name: "desk", ssh: { hostname: "desk.lan" }, addedAt: 1 });
		expect(await claimCommand.run(ctx)).toBe(15);
		expect(errText()).toContain("warden claim ios --host desk");
	});

	test("at a terminal: signs in and finishes the claim in one go", async () => {
		const server = fakeServer({ orgs: [{ id: "o1", name: "Acme", slug: "acme" }] });
		const s = setup(["ios"], { server, signedIn: false, hosts: [runner("mini")], ui: { confirm: [true] } });
		expect(await claimCommand.run(s.ctx)).toBe(0);
		expect(s.dials()[0]?.join(" ")).toContain("h-mini");
	});

	test("declined: exit 15 and no login started", async () => {
		const s = setup(["ios"], { signedIn: false, ui: { confirm: [false] } });
		expect(await claimCommand.run(s.ctx)).toBe(15);
		expect(s.paths()).toEqual([]);
	});
});
