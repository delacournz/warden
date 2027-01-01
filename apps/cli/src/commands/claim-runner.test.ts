import { afterEach, describe, expect, test } from "bun:test";
import type { ExecResult } from "@delacour/warden-core/exec";
import { getHost, putHost } from "@delacour/warden-core/hosts/registry";
import { expectContract } from "../contracts/contracts.testing";
import { relayFailureLine } from "../hosts/relay-dial";
import { type FakeServer, fakeServer } from "../remote/api.testing";
import { type TestContext, testContext } from "../testing";
import { claimCommand, createClaimCommand } from "./claim";
import type { ViewDeps } from "./view";

/** `warden claim --host <runner|auto> [--view]` against an organization's runners (fake API, fake host warden). */

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const CLAIMED = JSON.stringify({
	leases: [{ leaseId: "R1", platform: "ios", udid: "U1", name: "warden-iphone-1", action: "boot" }],
});

const runner = (name: string, more: Record<string, unknown> = {}) => ({
	id: `h-${name}`,
	name,
	status: "online",
	policy: { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false },
	version: "1.0.0",
	relayUrl: "wss://relay.warden.test",
	...more,
});

type Setup = { ctx: TestContext; server: FakeServer; argvs: string[][] };

function setup(argv: string[], hosts: unknown[], answer?: (remote: string[]) => ExecResult): Setup {
	const server = fakeServer();
	server.hosts = hosts;
	const argvs: string[][] = [];
	const ctx = testContext(argv, {
		fetch: server.fetch,
		exec: async (cmd: readonly string[]): Promise<ExecResult> => {
			argvs.push([...cmd]);
			const remote = cmd.slice(cmd.indexOf("--") + 2);
			if (answer) return answer(remote);
			if (remote[0] === "claim") return { exitCode: 0, stdout: CLAIMED, stderr: "" };
			return { exitCode: 0, stdout: '{"released":["R1"]}', stderr: "" };
		},
	});
	ctx.env = {
		...ctx.env,
		WARDEN_SESSION_ID: "s1",
		WARDEN_API_URL: "https://api.warden.test",
		WARDEN_TOKEN: server.token,
	};
	ctxs.push(ctx);
	return { ctx, server, argvs };
}

const flagValue = (argv: readonly string[], flag: string) => argv[argv.indexOf(flag) + 1];

describe("claim --host <name> with no local record", () => {
	test("found among the organization's runners: dialled at its relay URL, recorded, lease on it", async () => {
		const { ctx, argvs } = setup(["ios", "--host", "mini", "--json"], [runner("mini")]);
		expect(await claimCommand.run(ctx)).toBe(0);
		const dial = argvs[0] ?? [];
		expect(dial).toContain("__relay-dial");
		expect(flagValue(dial, "--relay-url")).toBe("wss://relay.warden.test");
		expect(flagValue(dial, "--host-id")).toBe("h-mini");
		expect(dial.join(" ")).not.toContain(ctx.env.WARDEN_TOKEN ?? "never");
		expect(JSON.parse(ctx.stdout.join("")).leases[0]).toMatchObject({ host: "mini", remoteLeaseId: "R1" });
		expect(getHost(ctx.db, "mini")?.relay?.relayUrl).toBe("wss://relay.warden.test");
	});

	test("a name no runner has: exit 15, naming the runners the member can use", async () => {
		const { ctx, argvs } = setup(["ios", "--host", "mnii"], [runner("mini"), runner("studio", { status: "offline" })]);
		expect(await claimCommand.run(ctx)).toBe(15);
		expect(ctx.stderr.join("\n")).toContain("runners you can use: mini (online), studio (offline)");
		expect(argvs).toEqual([]);
	});

	test("not signed in: the warden login message, exit 15", async () => {
		const { ctx } = setup(["ios", "--host", "mini"], [runner("mini")]);
		ctx.env = { ...ctx.env, WARDEN_TOKEN: undefined };
		expect(await claimCommand.run(ctx)).toBe(15);
		expect(ctx.stderr.join("\n")).toContain("run warden login");
	});

	test("a local ssh host of the same name wins, and an ssh claim makes no API call", async () => {
		const { ctx, argvs, server } = setup(["ios", "--host", "mini", "--json"], [runner("mini")]);
		putHost(ctx.db, { name: "mini", ssh: { hostname: "mini.tail" }, addedAt: 1 });
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(argvs[0]?.[0]).toBe("ssh");
		expect(server.calls).toEqual([]);
	});
});

describe("claim --host auto", () => {
	test("picks the online runner with the most room", async () => {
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
		const { ctx, argvs } = setup(
			["ios", "--host", "auto", "--json"],
			[
				runner("busy", { capacity: stat(4) }),
				runner("idle", { capacity: stat(0) }),
				runner("gone", { status: "offline" }),
			]
		);
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(flagValue(argvs[0] ?? [], "--host-id")).toBe("h-idle");
		expect(JSON.parse(ctx.stdout.join("")).leases[0].host).toBe("idle");
	});

	test("nothing usable: NO_CAPACITY's exit (7) and why for each runner", async () => {
		const { ctx, argvs } = setup(
			["ios", "--host", "auto"],
			[runner("gone", { status: "offline" }), runner("held", { status: "paused" })]
		);
		expect(await claimCommand.run(ctx)).toBe(7);
		expect(ctx.stderr.join("\n")).toContain("gone: offline; held: paused by an organization admin");
		expect(ctx.stderr.join("\n")).toContain("warden host ls shows each runner's status");
		// this machine's id is read to ask for a Warden Mac; no host is dialled
		expect(argvs.filter((argv) => argv[0] !== "ioreg")).toEqual([]);
	});

	test("nothing usable, --json: the envelope carries NO_CAPACITY (capacityReason no-runner) and a hint", async () => {
		for (const hosts of [[runner("gone", { status: "offline" })], []]) {
			const { ctx } = setup(["ios", "--host", "auto", "--json"], hosts);
			expect(await claimCommand.run(ctx)).toBe(7);
			const doc = JSON.parse(ctx.stdout.join(""));
			expectContract("warden.failure", doc);
			expect(doc.error).toMatchObject({
				code: "NO_CAPACITY",
				capacityReason: "no-runner",
				hint: expect.stringContaining("warden host ls"),
			});
		}
	});

	test("not signed in: the warden login message with HOST_UNKNOWN, exit 15, like --host <name>", async () => {
		const { ctx } = setup(["ios", "--host", "auto", "--json"], [runner("mini")]);
		ctx.env = { ...ctx.env, WARDEN_TOKEN: undefined };
		expect(await claimCommand.run(ctx)).toBe(15);
		const doc = JSON.parse(ctx.stdout.join(""));
		// validated first: toMatchObject writes its asymmetric matchers into the received object
		expectContract("warden.failure", doc);
		expect(doc.error).toMatchObject({ code: "HOST_UNKNOWN", message: expect.stringContaining("run warden login") });
	});
});

describe("relay failures a member sees on claim --host", () => {
	const fails =
		(line: string, exitCode = 255) =>
		() => ({ exitCode, stdout: "", stderr: line });

	test("paused: fixed copy, exit 12, asked once (not retried)", async () => {
		const { ctx, argvs } = setup(
			["ios", "--host", "mini"],
			[runner("mini")],
			fails(relayFailureLine({ kind: "paused" }))
		);
		expect(await claimCommand.run(ctx)).toBe(12);
		expect(ctx.stderr.join("\n")).toContain("mini: the runner is paused by an organization admin");
		expect(argvs).toHaveLength(1);
	});

	test("session expired: warden login, exit 13", async () => {
		const { ctx } = setup(["ios", "--host", "mini"], [runner("mini")], fails(relayFailureLine({ kind: "session" })));
		expect(await claimCommand.run(ctx)).toBe(13);
		expect(ctx.stderr.join("\n")).toContain("your session has expired: run warden login");
	});

	test("no access: one line for unknown, other org, revoked and not permitted, exit 15", async () => {
		const { ctx } = setup(["ios", "--host", "mini"], [runner("mini")], fails(relayFailureLine({ kind: "no-access" })));
		expect(await claimCommand.run(ctx)).toBe(15);
		expect(ctx.stderr.join("\n")).toContain("no such runner, or you do not have access");
	});

	test("the recorded runner is gone: the fix in the message, a hint that does not send them elsewhere, exit 15", async () => {
		const line = relayFailureLine({ kind: "stale-record", name: "mini", sameName: "one" });
		const hint = "warden host ls shows your host records and the runners you can use";
		const text = setup(["ios", "--host", "mini"], [runner("mini")], fails(line));
		expect(await claimCommand.run(text.ctx)).toBe(15);
		expect(text.ctx.stderr.join("\n")).toContain("run warden host rm mini, then try again");
		expect(text.ctx.stderr.join("\n")).toContain(hint);
		expect(text.argvs).toHaveLength(1);

		const json = setup(["ios", "--host", "mini", "--json"], [runner("mini")], fails(line));
		expect(await claimCommand.run(json.ctx)).toBe(15);
		const doc = JSON.parse(json.ctx.stdout.join(""));
		expectContract("warden.failure", doc);
		expect(doc.error).toMatchObject({
			code: "HOST_UNKNOWN",
			message: expect.stringContaining("run warden host rm mini, then try again"),
			hint,
		});
	});

	test("relay unreachable is retried, then says it is retryable", async () => {
		const { ctx, argvs } = setup(
			["ios", "--host", "mini"],
			[runner("mini")],
			fails(relayFailureLine({ kind: "unreachable", where: "relay.warden.test" }))
		);
		ctx.sleep = async () => {};
		expect(await claimCommand.run(ctx)).toBe(12);
		expect(argvs).toHaveLength(3);
		expect(ctx.stderr.join("\n")).toContain("(retryable)");
	});

	test("the runner policy's refusal as a --json envelope with exit 2 is exit 2 here too", async () => {
		const envelope = JSON.stringify({
			error: { message: "this runner is exclusive and another user is using it now" },
		});
		const { ctx } = setup(["ios", "--host", "mini"], [runner("mini")], () => ({
			exitCode: 2,
			stdout: envelope,
			stderr: "",
		}));
		expect(await claimCommand.run(ctx)).toBe(2);
		expect(ctx.stderr.join("\n")).toContain("mini: this runner is exclusive and another user is using it now");
	});

	test("the runner's own refusal passes through unchanged with exit 2", async () => {
		const line = "warden host uplink: too many open channels for you on this host (8)";
		const { ctx } = setup(["ios", "--host", "mini"], [runner("mini")], fails(`${line}\n`, 2));
		expect(await claimCommand.run(ctx)).toBe(2);
		expect(ctx.stderr).toContain(line);
	});
});

describe("claim --host … --view", () => {
	type Run = NonNullable<NonNullable<ViewDeps["live"]>["run"]>;

	function viewDeps(released: string[], run: Run): ViewDeps {
		return {
			config: async () => "lan",
			live: { ensure: async () => ({ success: true, data: { path: "/viewer", fresh: false } }), run },
			release: async (c, lease) => {
				released.push(lease.id);
				c.store().deleteLeases([lease.id]);
				return `released ${lease.id}`;
			},
		};
	}

	test("claims, shows the device and releases the lease when the viewer closes", async () => {
		const { ctx } = setup(["ios", "--host", "mini", "--view"], [runner("mini")]);
		const released: string[] = [];
		const shown: string[] = [];
		const cmd = createClaimCommand({
			view: viewDeps(released, async (_c, input) => {
				shown.push(input.where);
				return { kind: "closed", phases: {} };
			}),
		});
		expect(await cmd.run(ctx)).toBe(0);
		expect(shown).toEqual(["mini"]);
		expect(released).toHaveLength(1);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("Ctrl-C ends the view and releases the lease", async () => {
		const { ctx } = setup(["ios", "--host", "mini", "--view"], [runner("mini")]);
		const released: string[] = [];
		const cmd = createClaimCommand({
			view: viewDeps(released, (_c, { signal }) => {
				return new Promise((resolve) => {
					if (signal === undefined) return resolve({ kind: "viewer_failed", reason: "no signal", phases: {} });
					signal.addEventListener("abort", () => resolve({ kind: "stopped", phases: {} }), { once: true });
				});
			}),
		});
		const run = cmd.run(ctx);
		for (let i = 0; i < 100 && ctx.db.listLeases().length === 0; i++) await Bun.sleep(5);
		await Bun.sleep(5);
		process.emit("SIGINT");
		expect(await run).toBe(0);
		expect(released).toHaveLength(1);
	});

	test("a view that fails keeps the lease and says how to release it", async () => {
		const { ctx } = setup(["ios", "--host", "mini", "--view"], [runner("mini")]);
		const released: string[] = [];
		const cmd = createClaimCommand({
			view: viewDeps(released, async () => ({ kind: "fallback", reason: "no path", phases: {} })),
		});
		expect(await cmd.run(ctx)).toBe(1);
		expect(released).toEqual([]);
		const [lease] = ctx.db.listLeases();
		expect(lease).toBeDefined();
		expect(ctx.stderr.join("\n")).toContain(`lease ${lease?.id} is still held: warden release ${lease?.id}`);
	});

	test("a view that ends because the lease is gone prints no release hint", async () => {
		const { ctx } = setup(["ios", "--host", "mini", "--view"], [runner("mini")]);
		const released: string[] = [];
		const cmd = createClaimCommand({
			view: viewDeps(released, async (c) => {
				c.store().deleteLeases(ctx.db.listLeases().map((l) => l.id));
				return { kind: "lease_gone", phases: {} };
			}),
		});
		expect(await cmd.run(ctx)).toBe(11);
		expect(ctx.stderr.join("\n")).not.toContain("still held");
	});

	test("on a Mac --view alone still asks for --remote or --host; --json and --count are refused with --host", async () => {
		for (const [argv, text] of [
			[["ios", "--view"], "--view needs --remote or --host"],
			[["ios", "--host", "mini", "--view", "--json"], "drop --json"],
			[["ios", "--host", "mini", "--view", "--count", "2"], "drop --count"],
		] as const) {
			const { ctx } = setup([...argv], [runner("mini")]);
			ctx.os = "darwin";
			expect(await claimCommand.run(ctx)).toBe(1);
			expect(ctx.stderr.join("\n")).toContain(text);
		}
	});
});
