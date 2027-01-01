import { afterEach, describe, expect, test } from "bun:test";
import type { ExecResult } from "@delacour/warden-core/exec";
import { getHost, listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import { expectContract } from "../contracts/contracts.testing";
import { MAC_POLL_MS, MAC_WAIT_MS } from "../hosts/warden-mac";
import { acquires, macAcquired, macRow, relayRefuses, runnerRow, signedInTo } from "../hosts/warden-mac.testing";
import { type FakeServer, fakeServer } from "../remote/api.testing";
import { hashMachineId } from "../remote/machine";
import { scriptedUi, type TestContext, testContext } from "../testing";
import { claimCommand, createClaimCommand } from "./claim";
import { hostCommand } from "./host";

/** `warden claim ios` on a Warden Mac: a fake API, a fake host warden, and a clock only `sleep` moves. */

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const START = 1_000_000;
const BILLING = "https://app.warden.test/billing";
const MACHINE_UUID = "8F1C2D3E-4A5B-6C7D-8E9F-0A1B2C3D4E5F";

const CLAIMED = JSON.stringify({
	leases: [{ leaseId: "R1", platform: "ios", udid: "U1", name: "warden-iphone-1", action: "boot" }],
});

const refusal = (status: number, code: string, more: Record<string, unknown> = {}) => ({
	status,
	body: { success: false, code, error: `the server says ${code}`, ...more },
});

type Opts = {
	os?: NodeJS.Platform;
	ui?: Parameters<typeof scriptedUi>[0];
	/** this machine has an id to hash (`ioreg` answers on the default `darwin`) */
	machine?: boolean;
	/** the host warden's answer to a claim, by host id; undefined = it claims */
	claim?: (hostId: string) => ExecResult | undefined;
};

function setup(argv: string[], { os = "darwin", ui, claim, machine }: Opts = {}) {
	const server: FakeServer = fakeServer();
	const dialled: string[] = [];
	const slept: number[] = [];
	let now = START;
	const scripted = scriptedUi(ui ? { interactive: true, ...ui } : {});
	const offered: string[] = [];
	const { select } = scripted;
	scripted.select = (message, choices) => {
		offered.push(...choices.map((c) => c.label));
		return select(message, choices);
	};
	const spinners = { open: 0, most: 0 };
	const { spinner } = scripted;
	scripted.spinner = (text) => {
		const made = spinner(text);
		spinners.most = Math.max(spinners.most, ++spinners.open);
		return {
			...made,
			stop: () => {
				spinners.open--;
				made.stop();
			},
		};
	};
	const ctx = testContext(argv, {
		os,
		ui: scripted,
		fetch: server.fetch,
		now: () => now,
		sleep: async (ms) => {
			slept.push(ms);
			now += ms;
		},
		exec: async (cmd: readonly string[]): Promise<ExecResult> => {
			if (machine && cmd[0] === "ioreg")
				return { exitCode: 0, stdout: `"IOPlatformUUID" = "${MACHINE_UUID}"`, stderr: "" };
			if (!cmd.includes("claim")) return { exitCode: 0, stdout: "{}", stderr: "" };
			const hostId = cmd[cmd.indexOf("--host-id") + 1] ?? "?";
			dialled.push(hostId);
			return claim?.(hostId) ?? { exitCode: 0, stdout: CLAIMED, stderr: "" };
		},
	});
	ctx.env = {
		...ctx.env,
		WARDEN_SESSION_ID: "s1",
		...signedInTo(server),
	};
	ctxs.push(ctx);
	return {
		ctx,
		server,
		dialled,
		slept,
		offered,
		spinners,
		run: () => claimCommand.run(ctx),
		asked: () => acquires(server),
		/** stderr, with what was said while a spinner ran */
		err: () => [...ctx.stderr, ...scripted.events].join("\n"),
		lease: () => JSON.parse(ctx.stdout.join("")).leases[0],
		failure: () => {
			const doc = JSON.parse(ctx.stdout.join(""));
			expectContract("warden.failure", doc);
			return doc.error;
		},
	};
}

describe("where an iOS claim ends up", () => {
	const online = [runnerRow("mini")];
	const offline = [runnerRow("mini", { status: "offline" })];
	const cases: Array<[string, string[], unknown[], NodeJS.Platform, string]> = [
		["auto, a runner online", ["--host", "auto"], online, "darwin", "h-mini"],
		["auto, the runner offline", ["--host", "auto"], offline, "darwin", "h-warden-mac-1"],
		["auto, no runner", ["--host", "auto"], [], "darwin", "h-warden-mac-1"],
		["cloud, a runner online", ["--host", "cloud"], online, "darwin", "h-warden-mac-1"],
		["--remote, a runner online", ["--remote"], online, "darwin", "h-mini"],
		["--remote, no runner", ["--remote"], [], "darwin", "h-warden-mac-1"],
		["no flag on Linux, a runner online", [], online, "linux", "h-mini"],
		["no flag on Linux, no runner", [], [], "linux", "h-warden-mac-1"],
		["no flag on WSL / Windows, the runner offline", [], offline, "win32", "h-warden-mac-1"],
	];
	for (const [what, flags, hosts, os, want] of cases) {
		test(what, async () => {
			const s = setup(["ios", ...flags, "--json"], { os });
			s.server.hosts = hosts;
			s.server.acquire = [macAcquired(200, "online")];
			expect(await s.run()).toBe(0);
			expect(s.dialled).toEqual([want]);
			expect(s.lease()).toMatchObject({ host: want.slice(2), remoteLeaseId: "R1" });
			expect(s.asked().map((c) => c.body)).toEqual(want === "h-mini" ? [] : [{ platform: "ios" }]);
			expect(s.server.devices.size).toBe(0);
		});
	}

	test("a runner a server calls self_hosted is a runner; one of a kind this version does not know is left alone", async () => {
		const known = setup(["ios", "--host", "auto", "--json"]);
		known.server.hosts = [runnerRow("mini", { provider: "self_hosted" })];
		expect(await known.run()).toBe(0);
		expect(known.dialled).toEqual(["h-mini"]);
		const newer = setup(["ios", "--host", "auto", "--json"]);
		newer.server.hosts = [runnerRow("odd", { provider: "something_new" })];
		newer.server.acquire = [macAcquired(200, "online")];
		expect(await newer.run()).toBe(0);
		expect(newer.dialled).toEqual(["h-warden-mac-1"]);
	});

	test("--remote --view --json on a host: the claim's document is one line and all of stdout, then the viewer", async () => {
		const s = setup(["ios", "--remote", "--view", "--json"]);
		s.server.acquire = [macAcquired(200, "online")];
		const shown: string[] = [];
		const command = createClaimCommand({
			view: {
				config: async () => "lan",
				live: {
					ensure: async () => ({ success: true, data: { path: "/viewer", fresh: false } }),
					run: async (_ctx, input) => {
						shown.push(String(input.firstLine.deviceId));
						return { kind: "closed", phases: {} };
					},
				},
				release: async (c, lease) => {
					c.store().deleteLeases([lease.id]);
					return `released ${lease.id}`;
				},
			},
		});
		expect(await command.run(s.ctx)).toBe(0);
		expect(shown).toEqual(["U1"]);
		const lines = s.ctx.stdout.join("\n").trim().split("\n");
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] ?? "")).toMatchObject({ udids: ["U1"] });
	});

	test("a listed Warden Mac is never claimed on without asking for one", async () => {
		const s = setup(["ios", "--host", "auto", "--json"]);
		s.server.hosts = [macRow("online", 1)];
		s.server.acquire = [macAcquired(200, "online", 2)];
		expect(await s.run()).toBe(0);
		expect(s.dialled).toEqual(["h-warden-mac-2"]);
	});

	test("no flag on a Mac stays on it: no API call", async () => {
		const s = setup(["ios", "--no-wait"]);
		s.server.acquire = [macAcquired(200, "online")];
		await s.run();
		expect(s.server.calls).toEqual([]);
		expect(s.dialled).toEqual([]);
	});

	test("android never asks for a Mac", async () => {
		const auto = setup(["android", "--host", "auto"]);
		const cloud = setup(["android", "--host", "cloud"]);
		const remote = setup(["android", "--remote", "--json"]);
		for (const s of [auto, cloud, remote]) s.server.acquire = [macAcquired(200, "online")];
		expect(await auto.run()).toBe(7);
		expect(await cloud.run()).toBe(1);
		expect(cloud.err()).toContain("no Android emulators");
		expect(cloud.server.calls).toEqual([]);
		expect(await remote.run()).toBe(0);
		expect(remote.server.devices.size).toBe(1);
		for (const s of [auto, cloud, remote]) expect(s.asked()).toEqual([]);
	});

	test("a server with no Warden Macs: --remote still leases a hosted device, cloud says there are none", async () => {
		const remote = setup(["ios", "--remote", "--json"]);
		expect(await remote.run()).toBe(0);
		expect(remote.server.devices.size).toBe(1);
		const cloud = setup(["ios", "--host", "cloud", "--json"]);
		expect(await cloud.run()).toBe(7);
		expect(cloud.failure().message).toContain("no Warden Macs");
	});

	test("--remote keeps --host's rules for --view", async () => {
		const s = setup(["ios", "--remote", "--view", "--count", "2"]);
		expect(await s.run()).toBe(1);
		expect(s.err()).toContain("drop --count");
		expect(s.server.calls).toEqual([]);
	});
});

describe("--no-wait", () => {
	const startsNone = (s: ReturnType<typeof setup>) => {
		expect(s.asked()).toEqual([]);
		expect(s.slept).toEqual([]);
		expect(s.server.calls.some((c) => c.path === "/v1/billing")).toBe(false);
		expect(s.err()).not.toContain("billed per minute");
	};

	test("claims on a Mac that is online, without asking for one", async () => {
		for (const flags of [["--host", "cloud"], ["--host", "auto"], ["--remote"]]) {
			const s = setup(["ios", ...flags, "--json", "--no-wait"]);
			s.server.hosts = [macRow("booting", 2), macRow("online")];
			s.server.acquire = [macAcquired(202, "requested", 3)];
			expect(await s.run()).toBe(0);
			expect(s.dialled).toEqual(["h-warden-mac-1"]);
			startsNone(s);
		}
	});

	test.each([
		["booting", "warden-mac-1 is still starting (booting) and --no-wait was given"],
		["stopped", "no Warden Mac is online"],
		["draining", "no Warden Mac is online"],
	])("the only Mac is %s: fails at once and starts none", async (state, said) => {
		for (const flags of [["--host", "cloud"], ["--host", "auto"], ["--remote"]]) {
			const s = setup(["ios", ...flags, "--json", "--no-wait"]);
			s.server.hosts = [macRow(state)];
			s.server.acquire = [macAcquired(202, "requested")];
			expect(await s.run()).toBe(7);
			expect(s.failure()).toMatchObject({ code: "NO_CAPACITY", capacityReason: "no-runner" });
			expect(s.failure().message).toContain(said);
			expect(s.dialled).toEqual([]);
			expect(s.server.devices.size).toBe(0);
			expect(listHosts(s.ctx.db)).toEqual([]);
			startsNone(s);
		}
	});

	test("no Warden Mac listed at all: --host cloud fails, --remote leases a hosted simulator as before", async () => {
		const cloud = setup(["ios", "--host", "cloud", "--json", "--no-wait"]);
		cloud.server.acquire = [macAcquired(202, "requested")];
		expect(await cloud.run()).toBe(7);
		startsNone(cloud);
		const remote = setup(["ios", "--remote", "--json", "--no-wait"]);
		remote.server.readyAfterGets = 0;
		remote.server.acquire = [macAcquired(202, "requested")];
		await remote.run();
		expect(remote.asked()).toEqual([]);
		expect(remote.err()).toContain("using a hosted simulator");
		expect(remote.server.calls.some((c) => c.method === "POST" && c.path === "/v1/devices")).toBe(true);
	});

	test("off macOS with no runner and no Mac listed: says that dropping --no-wait may start one", async () => {
		const s = setup(["ios", "--json", "--no-wait"], { os: "linux" });
		s.server.acquire = [macAcquired(202, "requested")];
		expect(await s.run()).toBe(7);
		expect(s.failure()).toMatchObject({ code: "NO_CAPACITY", capacityReason: "no-runner" });
		expect(s.failure().hint).toContain("claim again without --no-wait");
		expect(s.asked()).toEqual([]);
		const waits = setup(["ios", "--json"], { os: "linux" });
		waits.server.acquire = [refusal(403, "WARDEN_MACS_OFF")];
		await waits.run();
		expect(waits.failure().hint).not.toContain("--no-wait");
	});

	test("a Mac that turns the claim away is not replaced by starting one", async () => {
		const s = setup(["ios", "--host", "cloud", "--json", "--no-wait"], { claim: () => relayRefuses() });
		s.server.hosts = [macRow("online")];
		s.server.acquire = [macAcquired(202, "requested", 2)];
		expect(await s.run()).toBe(7);
		startsNone(s);
	});
});

describe("the free trial", () => {
	test("asking for a Mac sends the hashed machine id as X-Warden-Machine, never the raw id", async () => {
		const s = setup(["ios", "--remote", "--json"], { machine: true });
		s.server.acquire = [macAcquired(200, "online")];
		expect(await s.run()).toBe(0);
		expect(s.asked().map((c) => c.machine)).toEqual([hashMachineId(MACHINE_UUID.toLowerCase())]);
		expect(JSON.stringify(s.server.calls).toLowerCase()).not.toContain(MACHINE_UUID.toLowerCase());
	});

	test("no machine id: asks without the header", async () => {
		const s = setup(["ios", "--host", "cloud", "--json"]);
		s.server.acquire = [macAcquired(200, "online")];
		expect(await s.run()).toBe(0);
		expect(s.asked().map((c) => c.machine)).toEqual([undefined]);
	});

	test("a server that needs one says so, on every way in, and --remote does not fall back", async () => {
		for (const flags of [["--remote"], ["--host", "auto"], ["--host", "cloud"]]) {
			const s = setup(["ios", ...flags, "--json"]);
			s.server.acquire = [refusal(403, "MACHINE_REQUIRED_FOR_TRIAL")];
			expect(await s.run()).toBe(1);
			expect(s.failure()).toMatchObject({ code: "machine_required_for_trial" });
			expect(s.failure().message).toContain("run warden login on your own machine");
			expect(s.server.devices.size).toBe(0);
		}
	});
});

describe("while the Mac starts", () => {
	test("each state once, the notice once, then the claim: one JSON document", async () => {
		const s = setup(["ios", "--host", "cloud", "--json"]);
		s.server.billing = { ...s.server.billing, macRatePerMinuteUsd: 0.1, macStorageRatePerGbMonthUsd: 0.08 };
		s.server.acquire = [macAcquired(202, "requested")];
		const states = ["requested", "creating", "creating", "booting", "online"];
		s.server.hostGet = (_id, nth) => macRow(states[nth - 1] ?? "online");
		expect(await s.run()).toBe(0);
		expect(s.slept).toEqual(Array(5).fill(MAC_POLL_MS));
		for (const state of ["requested", "creating", "booting"]) {
			expect(
				s
					.err()
					.split("\n")
					.filter((l) => l.includes(`warden-mac-1: ${state}…`))
			).toHaveLength(1);
		}
		expect(s.err()).toContain("billed per minute while it runs ($0.10/min)");
		expect(s.err()).toContain("its saved disk is billed at $0.08 per GB a month");
		expect(s.lease().host).toBe("warden-mac-1");
		expect(getHost(s.ctx.db, "warden-mac-1")?.managed).toBe(true);
	});

	test("the notice is said once for one start, again for the next, never for a Mac that runs", async () => {
		const s = setup(["ios", "--host", "cloud", "--json"]);
		const said = async (answer: { status: number; body: unknown }, n = 1) => {
			const earlier = s.err().split("billed per minute").length;
			s.server.acquire = [answer];
			s.server.hostGet = () => macRow("online", n);
			expect(await s.run()).toBe(0);
			return s.err().split("billed per minute").length > earlier;
		};
		expect(await said(macAcquired(200, "online"))).toBe(false);
		expect(s.server.calls.some((c) => c.path === "/v1/billing")).toBe(false);
		expect(await said(macAcquired(202, "booting"))).toBe(true);
		expect(await said(macAcquired(202, "booting"))).toBe(false);
		expect(await said(macAcquired(202, "booting", 2), 2)).toBe(true);
	});

	test("waits its default or --wait, and leaves nothing behind", async () => {
		for (const [flags, waited] of [
			[[], MAC_WAIT_MS],
			[["--wait", "12s"], 12_000],
		] as const) {
			const s = setup(["ios", "--host", "cloud", "--json", ...flags]);
			s.server.acquire = [macAcquired(202, "booting")];
			s.server.hostGet = () => macRow("booting");
			expect(await s.run()).toBe(7);
			expect(s.slept.reduce((a, b) => a + b, 0)).toBe(waited);
			expect(s.failure()).toMatchObject({ code: "NO_CAPACITY", capacityReason: "no-runner" });
			expect(s.err()).toContain("still starting (booting)");
			expect(s.dialled).toEqual([]);
			expect(s.ctx.db.listLeases()).toEqual([]);
			expect(listHosts(s.ctx.db)).toEqual([]);
		}
	});

	test("a start that fails says why, in the server's words", async () => {
		const s = setup(["ios", "--host", "cloud"]);
		s.server.acquire = [macAcquired(202, "creating")];
		s.server.hostGet = () => macRow("failed", 1, { failure: { reason: "create_failed", message: "no Mac was free" } });
		expect(await s.run()).toBe(7);
		expect(s.err()).toContain("warden-mac-1 did not start: no Mac was free");
		expect(s.asked()).toHaveLength(1);
	});

	test("an end the host had with an earlier Mac is not this one's", async () => {
		const s = setup(["ios", "--host", "cloud", "--json"]);
		s.server.acquire = [macAcquired(202, "requested")];
		s.server.hostGet = (_id, nth) => (nth === 1 ? macRow("stopped", 1, { instanceId: "older" }) : macRow("online"));
		expect(await s.run()).toBe(0);
		expect(s.asked()).toHaveLength(1);
	});

	test("a dropped look is not an answer", async () => {
		const s = setup(["ios", "--host", "cloud", "--json"]);
		s.server.acquire = [macAcquired(202, "booting")];
		s.server.hostGet = (_id, nth) => (nth === 1 ? new Response("oops", { status: 502 }) : macRow("online"));
		expect(await s.run()).toBe(0);
	});

	test("every Mac busy: queues on the one the server names; with none named it fails at once", async () => {
		const queued = setup(["ios", "--host", "cloud", "--json"]);
		queued.server.acquire = [
			{ status: 429, body: { ...refusal(429, "POOL_AT_MAX").body, ...macAcquired(429, "online").body } },
		];
		expect(await queued.run()).toBe(0);
		expect(queued.err()).toContain("the claim queues on warden-mac-1");
		const full = setup(["ios", "--host", "cloud", "--json"]);
		full.server.acquire = [refusal(429, "POOL_AT_MAX")];
		expect(await full.run()).toBe(7);
		expect(full.slept).toEqual([]);
	});
});

describe("a Mac that is going away", () => {
	for (const state of ["draining", "stopping", "stopped"]) {
		test(`${state} while it was waited for: another one, once`, async () => {
			const s = setup(["ios", "--host", "auto", "--json"]);
			s.server.acquire = [macAcquired(202, "booting"), macAcquired(200, "online", 2)];
			s.server.hostGet = () => macRow(state);
			expect(await s.run()).toBe(0);
			expect(s.dialled).toEqual(["h-warden-mac-2"]);
			const again = setup(["ios", "--host", "auto"]);
			again.server.acquire = [macAcquired(202, "booting")];
			again.server.hostGet = () => macRow(state);
			expect(await again.run()).toBe(7);
			expect(again.asked()).toHaveLength(2);
		});
	}

	for (const [what, flags, os] of [
		["--host auto", ["--host", "auto"], "darwin"],
		["--host cloud", ["--host", "cloud"], "darwin"],
		["--remote", ["--remote"], "darwin"],
		["no flag on Linux", [], "linux"],
	] as const) {
		test(`${what}: the relay turns the claim away, so it waits for another Mac and claims there`, async () => {
			const s = setup(["ios", ...flags, "--json"], {
				os,
				claim: (id) => (id === "h-warden-mac-1" ? relayRefuses() : undefined),
			});
			s.server.acquire = [macAcquired(200, "online"), macAcquired(202, "booting", 2)];
			s.server.hostGet = () => macRow("online", 2);
			expect(await s.run()).toBe(0);
			expect(s.dialled).toEqual(["h-warden-mac-1", "h-warden-mac-2"]);
			expect(s.lease().host).toBe("warden-mac-2");
			expect(s.err()).toContain("warden-mac-1 is stopping: getting another Warden Mac");
			expect(s.ctx.db.listLeases()).toHaveLength(1);
		});
	}

	test("moving to a Mac that has to start keeps one spinner, which carries its progress", async () => {
		const s = setup(["ios", "--host", "cloud"], {
			claim: (id) => (id === "h-warden-mac-1" ? relayRefuses() : undefined),
		});
		s.server.acquire = [macAcquired(200, "online"), macAcquired(202, "booting", 2)];
		s.server.hostGet = () => macRow("online", 2);
		expect(await s.run()).toBe(0);
		expect(s.spinners).toEqual({ open: 0, most: 1 });
		expect(s.err()).toContain("log: starting warden-mac-2");
		expect(s.err()).toContain("warden-mac-2 is online");
		expect(s.err()).toContain("billed per minute");
		expect(s.err()).toContain("ok: claimed warden-iphone-1 on warden-mac-2");
	});

	test("Ctrl-C while the other Mac starts ends the claim at once", async () => {
		const handlers: Array<() => void> = [];
		const s = setup(["ios", "--host", "cloud"], { claim: () => relayRefuses() });
		s.server.acquire = [macAcquired(200, "online"), macAcquired(202, "booting", 2)];
		s.server.hostGet = () => macRow("booting", 2);
		s.ctx.sleep = () => {
			for (const press of handlers) press();
			return new Promise(() => {});
		};
		const command = createClaimCommand({
			onSignal: (signal, handler) => {
				if (signal === "SIGINT") handlers.push(handler);
				return () => {};
			},
		});
		expect(await command.run(s.ctx)).toBe(130);
		expect(s.ctx.db.listLeases()).toEqual([]);
	});

	test("turned away twice: it stops there", async () => {
		const s = setup(["ios", "--host", "cloud", "--json"], { claim: () => relayRefuses() });
		s.server.acquire = [macAcquired(200, "online"), macAcquired(200, "online", 2)];
		expect(await s.run()).toBe(7);
		expect(s.dialled).toHaveLength(2);
		expect(s.failure()).toMatchObject({ code: "NO_CAPACITY", capacityReason: "no-runner" });
	});

	test("the relay's other refusals are not a reason for another Mac", async () => {
		const text = "This organization has no credit left for a Warden Mac: top up to claim one";
		const s = setup(["ios", "--host", "cloud"], { claim: () => relayRefuses(text) });
		s.server.acquire = [macAcquired(200, "online")];
		expect(await s.run()).toBe(12);
		expect(s.err()).toContain(text);
		expect(s.asked()).toHaveLength(1);
	});

	test("named: says so and suggests --host auto, from the API or the relay, and gets no other", async () => {
		for (const recorded of [false, true]) {
			const s = setup(["ios", "--host", "warden-mac-1", "--json"]);
			s.server.hosts = [macRow("draining")];
			if (recorded) {
				putHost(s.ctx.db, {
					name: "warden-mac-1",
					ssh: { hostname: "relay" },
					addedAt: 1,
					managed: true,
					relay: { apiUrl: "https://api.warden.test", hostId: "h-warden-mac-1" },
				});
			}
			expect(await s.run()).toBe(7);
			expect(s.failure().message).toContain("is stopping and takes no new claims");
			expect(s.err()).toContain("--host auto");
			expect(s.dialled).toEqual([]);
			expect(s.asked()).toEqual([]);
		}
		const late = setup(["ios", "--host", "warden-mac-1"], { claim: () => relayRefuses() });
		late.server.hosts = [macRow("online")];
		expect(await late.run()).toBe(7);
		expect(late.err()).toContain("--host auto");
		expect(late.asked()).toEqual([]);
	});

	test("a repeated idempotency key goes back to the Mac that holds its device, and starts none", async () => {
		for (const flags of [["--host", "auto"], ["--host", "cloud"], ["--remote"]]) {
			const s = setup(["ios", ...flags, "--json", "--idempotency-key", "k1"]);
			s.server.acquire = [macAcquired(200, "online"), macAcquired(200, "online", 2)];
			s.server.hosts = [macRow("online")];
			expect(await s.run()).toBe(0);
			s.ctx.stdout.splice(0);
			expect(await s.run()).toBe(0);
			expect(s.asked()).toHaveLength(1);
			expect(s.dialled).toEqual(["h-warden-mac-1", "h-warden-mac-1"]);
			expect(s.ctx.db.listLeases()).toHaveLength(1);
		}
	});
});

test("a repeated key whose Mac is about to stop starts no second one, and keeps its lease", async () => {
	const s = setup(["ios", "--host", "auto", "--json", "--idempotency-key", "k1"]);
	s.server.acquire = [macAcquired(200, "online"), macAcquired(200, "online", 2)];
	expect(await s.run()).toBe(0);
	s.ctx.stdout.splice(0);
	s.server.hosts = [macRow("draining")];
	expect(await s.run()).toBe(7);
	expect(s.failure().message).toContain("is stopping");
	expect(s.asked()).toHaveLength(1);
	expect(s.ctx.db.listLeases()).toHaveLength(1);
});

test("the advice for a held key works: release, then the same claim gets another Mac", async () => {
	const flagSets = [["--host", "auto"], ["--host", "cloud"], ["--remote"], ["--host", "warden-mac-1"]];
	for (const flags of flagSets) {
		for (const where of ["the API says so", "the relay says so"]) {
			let going = false;
			const s = setup(["ios", "--host", "cloud", "--json", "--idempotency-key", "k1"], {
				claim: (id) => (going && id === "h-warden-mac-1" ? relayRefuses() : undefined),
			});
			s.server.acquire = [macAcquired(200, "online")];
			expect(await s.run()).toBe(0);
			const held = s.lease().leaseId;
			going = true;
			s.server.hosts = [macRow(where === "the API says so" ? "stopped" : "online")];
			s.server.acquire = [macAcquired(200, "online", 2)];
			const again = createClaimCommand();
			s.ctx.argv = ["ios", ...flags, "--json", "--idempotency-key", "k1"];
			s.ctx.stdout.splice(0);
			expect(await again.run(s.ctx)).toBe(7);
			expect(s.failure().message).toContain(`warden release ${held}`);
			expect(s.failure().message).not.toContain("--host auto gets another");
			expect(s.ctx.db.listLeases()).toHaveLength(1);
			s.ctx.db.deleteLeases([held]);
			s.ctx.argv = ["ios", "--host", "cloud", "--json", "--idempotency-key", "k1"];
			s.ctx.stdout.splice(0);
			expect(await again.run(s.ctx)).toBe(0);
			expect(s.lease().host).toBe("warden-mac-2");
		}
	}
});

describe("an acquire that fails is the same answer whether it is the first or the one after a stopping Mac", () => {
	const answers = {
		"402": refusal(402, "CREDITS_EXHAUSTED", { billingUrl: BILLING }),
		"402 with no link": refusal(402, "CREDITS_EXHAUSTED"),
		suspended: refusal(403, "BILLING_SUSPENDED", { billingUrl: BILLING }),
		"at the limit": refusal(429, "POOL_AT_MAX"),
		"session expired": refusal(401, "UNAUTHORIZED"),
		"not offered": refusal(409, "POOL_DISABLED"),
	};
	for (const [what, answer] of Object.entries(answers)) {
		test(what, async () => {
			const outcome = async (acquire: FakeServer["acquire"]) => {
				const s = setup(["ios", "--host", "cloud", "--json"], { claim: () => relayRefuses() });
				s.server.acquire = acquire;
				const code = await s.run();
				expect(s.server.devices.size).toBe(0);
				return { code, error: s.failure() };
			};
			const first = await outcome([answer]);
			expect(await outcome([macAcquired(200, "online"), answer])).toEqual(first);
			if (what === "402") expect(first.error).toMatchObject({ code: "credits_exhausted", billingUrl: BILLING });
		});
	}

	test("402 on every way in, and --remote does not fall back", async () => {
		for (const [flags, os] of [
			[["--remote"], "darwin"],
			[["--host", "auto"], "darwin"],
			[[], "linux"],
		] as const) {
			const s = setup(["ios", ...flags, "--json"], { os, claim: () => relayRefuses() });
			s.server.acquire = [macAcquired(200, "online"), answers["402"]];
			expect(await s.run()).toBe(1);
			expect(s.failure()).toEqual({
				code: "credits_exhausted",
				message: `The organization has no credit: ${BILLING}`,
				billingUrl: BILLING,
			});
			expect(s.server.devices.size).toBe(0);
		}
	});
});

describe("no Mac to be had", () => {
	test("402: no credit, with the billing link the API gave", async () => {
		for (const [flags, os] of [
			[["--host", "auto"], "darwin"],
			[["--host", "cloud"], "darwin"],
			[["--remote"], "darwin"],
			[[], "linux"],
		] as const) {
			const s = setup(["ios", ...flags, "--json"], { os });
			s.server.acquire = [refusal(402, "CREDITS_EXHAUSTED", { billingUrl: BILLING })];
			expect(await s.run()).toBe(1);
			expect(s.failure()).toEqual({
				code: "credits_exhausted",
				message: `The organization has no credit: ${BILLING}`,
				billingUrl: BILLING,
			});
		}
	});

	test("suspended billing keeps the link", async () => {
		const s = setup(["ios", "--host", "cloud"]);
		s.server.acquire = [refusal(403, "BILLING_SUSPENDED", { billingUrl: BILLING })];
		expect(await s.run()).toBe(1);
		expect(s.err()).toContain(BILLING);
	});

	for (const [status, code] of [
		[409, "REMOTE_NOT_READY"],
		[409, "POOL_DISABLED"],
		[503, "MACS_UNAVAILABLE"],
		[503, "RELAY_NOT_CONFIGURED"],
	] as const) {
		test(`${code}: exit 7 with the server's words, and why the runners cannot take it either`, async () => {
			const s = setup(["ios", "--host", "auto", "--json"]);
			s.server.hosts = [runnerRow("mini", { status: "offline" })];
			s.server.acquire = [refusal(status, code)];
			expect(await s.run()).toBe(7);
			expect(s.failure()).toMatchObject({ code: "NO_CAPACITY", capacityReason: "no-runner" });
			expect(s.err()).toContain("mini: offline");
			expect(s.err()).toContain(`the server says ${code}`);
		});
	}

	test("--host cloud without Warden Macs: the hint names the other devices, never waiting or retrying", async () => {
		for (const [status, code] of [
			[503, "MACS_UNAVAILABLE"],
			[409, "POOL_DISABLED"],
		] as const) {
			const s = setup(["ios", "--host", "cloud", "--json"]);
			s.server.acquire = [refusal(status, code)];
			expect(await s.run()).toBe(7);
			expect(s.err()).toContain("warden claim ios --remote");
			expect(s.err()).not.toContain("retry once devices free up");
		}
	});

	const NOT_HAD = [
		["404", []],
		["REMOTE_NOT_READY", [refusal(409, "REMOTE_NOT_READY")]],
		["POOL_DISABLED", [refusal(409, "POOL_DISABLED")]],
		["MACS_UNAVAILABLE", [refusal(503, "MACS_UNAVAILABLE")]],
		["RELAY_NOT_CONFIGURED", [refusal(503, "RELAY_NOT_CONFIGURED")]],
	] as const;
	const FALLBACK = "no Warden Mac is available: using a hosted simulator";

	for (const [code, acquire] of NOT_HAD) {
		const world = (flags: string[], opts: Opts = {}) => {
			const s = setup(["ios", ...flags], opts);
			s.server.acquire = [...acquire];
			return s;
		};

		test(`${code}, --remote: the hosted simulator, today's JSON, one line on stderr`, async () => {
			for (const hosts of [[], [runnerRow("mini", { status: "offline" })]]) {
				const s = world(["--remote", "--json", "--profile", "iphone-17"]);
				s.server.hosts = hosts;
				expect(await s.run()).toBe(0);
				expect(JSON.parse(s.ctx.stdout.join(""))).toEqual({
					leases: [
						{
							leaseId: expect.any(String),
							remote: true,
							remoteId: "rd1",
							platform: "ios",
							name: "iphone-17",
							action: "remote",
						},
					],
					remoteIds: ["rd1"],
					via: "session",
				});
				expect(s.ctx.stderr.filter((l) => l.includes("Warden Mac"))).toEqual([expect.stringContaining(FALLBACK)]);
				expect(s.dialled).toEqual([]);
			}
		});

		/** the first Mac is acquired, then going away; the next acquire is the refusal */
		const turnedAway = (flags: string[], where: "by the relay" | "while it starts") => {
			const s = setup(["ios", ...flags, "--json"], { claim: () => relayRefuses() });
			const refused = acquire.length > 0 ? [...acquire] : [refusal(404, "NOT_FOUND")];
			s.server.acquire = [
				where === "by the relay" ? macAcquired(200, "online") : macAcquired(202, "booting"),
				...refused,
			];
			s.server.hostGet = () => macRow("draining");
			return s;
		};

		for (const where of ["by the relay", "while it starts"] as const) {
			test(`${code} for the second Mac, the first turned away ${where}: --remote falls back the same way`, async () => {
				const s = turnedAway(["--remote", "--profile", "iphone-17"], where);
				expect(await s.run()).toBe(0);
				expect(s.asked()).toHaveLength(2);
				const doc = JSON.parse(s.ctx.stdout.join(""));
				expect(doc).toMatchObject({ remoteIds: ["rd1"], leases: [{ remote: true, name: "iphone-17" }] });
				expect(doc.udids).toBeUndefined();
				expect(s.err().split(FALLBACK)).toHaveLength(2);
				expect(s.ctx.db.listLeases().map((l) => l.resource.kind)).toEqual(["remote-device"]);
			});

			test(`${code} for the second Mac, the first turned away ${where}: --host cloud and auto fail`, async () => {
				for (const pick of ["cloud", "auto"]) {
					const s = turnedAway(["--host", pick], where);
					expect(await s.run()).toBe(7);
					expect(s.failure()).toMatchObject({ code: "NO_CAPACITY", capacityReason: "no-runner" });
					expect(s.err()).not.toContain(FALLBACK);
					expect(s.server.devices.size).toBe(0);
				}
			});
		}

		test(`${code}, --remote: no credit for the hosted simulator exits 1 as today`, async () => {
			const s = world(["--remote", "--json"]);
			s.server.createError = refusal(402, "CREDITS_EXHAUSTED", { billingUrl: BILLING });
			expect(await s.run()).toBe(1);
			expect(s.failure()).toMatchObject({ code: "credits_exhausted", billingUrl: BILLING });
		});

		test(`${code}, --host cloud: fails with exit 7 and leases nothing`, async () => {
			const s = world(["--host", "cloud", "--json"]);
			expect(await s.run()).toBe(7);
			expect(s.failure().message).toContain(code === "404" ? "no Warden Macs" : `the server says ${code}`);
			expect(s.err()).not.toContain(FALLBACK);
			expect(s.server.devices.size).toBe(0);
		});

		test(`${code}, no flag on Linux: the menu and the hint offer to rent one`, async () => {
			const menu = world([], { os: "linux", ui: { select: [undefined] } });
			expect(await menu.run()).toBe(1);
			expect(menu.offered).toEqual(["Set up a Mac as a runner", "Rent a hosted simulator now"]);
			const picked = world([], { os: "linux", ui: { select: ["remote"] } });
			expect(await picked.run()).toBe(0);
			expect(picked.server.devices.size).toBe(1);
			const agent = world(["--json"], { os: "linux" });
			expect(await agent.run()).toBe(7);
			expect(agent.failure().hint).toContain("warden claim ios --remote");
			expect(agent.server.devices.size).toBe(0);
		});
	}
});

describe("the runner list cannot be read", () => {
	for (const status of [500, 503, 429]) {
		test(`${status}: --remote leases a hosted simulator and says so`, async () => {
			const s = setup(["ios", "--remote", "--json"]);
			s.server.hostsError = refusal(status, "UNAVAILABLE");
			s.server.acquire = [macAcquired(200, "online")];
			expect(await s.run()).toBe(0);
			expect(s.server.devices.size).toBe(1);
			expect(JSON.parse(s.ctx.stdout.join("")).remoteIds).toEqual(["rd1"]);
			expect(s.ctx.stderr.filter((l) => l.includes("using a hosted simulator"))).toEqual([
				expect.stringContaining(`the server says UNAVAILABLE: using a hosted simulator`),
			]);
			expect(s.asked()).toEqual([]);
		});
	}

	test("an expired login still says to sign in, and leases nothing", async () => {
		const s = setup(["ios", "--remote", "--json"]);
		s.server.hostsError = refusal(401, "UNAUTHORIZED");
		expect(await s.run()).toBe(15);
		expect(s.failure()).toMatchObject({ code: "HOST_UNKNOWN", hint: expect.stringContaining("warden login") });
		expect(s.server.devices.size).toBe(0);
	});

	test("--host auto does not fall back", async () => {
		const s = setup(["ios", "--host", "auto", "--json"]);
		s.server.hostsError = refusal(503, "UNAVAILABLE");
		expect(await s.run()).toBe(15);
		expect(s.server.devices.size).toBe(0);
	});
});

test("cloud is a reserved host name", async () => {
	const s = setup(["add", "cloud", "--ssh", "me@mac"]);
	expect(await hostCommand.run(s.ctx)).toBe(1);
	expect(s.err()).toContain("cloud is reserved");
	expect(listHosts(s.ctx.db)).toEqual([]);
});
