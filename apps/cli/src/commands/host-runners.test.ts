import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getHost, putHost } from "@delacour/warden-core/hosts/registry";
import { type FakeServer, fakeServer } from "../remote/api.testing";
import { type TestContext, testContext } from "../testing";
import { currentBuild } from "../update/build-info";
import { hostCommand } from "./host";

/** `warden host ls` with the organization's runners, and the name `auto`. */

const VERSION = currentBuild().version;

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const RUNNERS = [
	{
		id: "h-mini",
		name: "mini",
		status: "online",
		policy: { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false },
		version: "1.2.0",
		relayUrl: "wss://relay.warden.test",
	},
	{
		id: "h-studio",
		name: "studio",
		status: "paused",
		policy: { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false },
		version: null,
		relayUrl: "wss://relay.warden.test",
	},
];

function setup(argv: string[], signedIn = true): { ctx: TestContext; server: FakeServer } {
	const server = fakeServer();
	server.hosts = RUNNERS;
	const ctx = testContext(argv, { fetch: server.fetch });
	ctx.env = {
		...ctx.env,
		WARDEN_API_URL: "https://api.warden.test",
		...(signedIn ? { WARDEN_TOKEN: server.token } : {}),
	};
	putHost(ctx.db, { name: "lab", ssh: { hostname: "lab.tail", user: "ci" }, version: "1.2.0", addedAt: 1 });
	ctxs.push(ctx);
	return { ctx, server };
}

describe("warden host ls", () => {
	test("local hosts, then the organization's runners marked relayed with their status; no token or URL", async () => {
		const { ctx, server } = setup(["ls"]);
		expect(await hostCommand.run(ctx)).toBe(0);
		const text = ctx.stdout.join("\n");
		expect(text).toContain("lab");
		expect(text).toMatch(/mini\s+relayed\s+online\s+1\.2\.0/);
		expect(text).toMatch(/studio\s+relayed\s+paused/);
		expect(text).not.toContain(server.token);
		expect(text).not.toContain("wss://");
	});

	test("--json keeps hosts and adds runners (id, name, status, version, the local name using it)", async () => {
		const { ctx, server } = setup(["ls", "--json"]);
		putHost(ctx.db, {
			name: "mini",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "https://api.warden.test", hostId: "h-mini", relayUrl: "wss://relay.warden.test" },
			addedAt: 2,
		});
		expect(await hostCommand.run(ctx)).toBe(0);
		const doc = JSON.parse(ctx.stdout.join(""));
		expect(doc.hosts.map((h: { name: string }) => h.name)).toEqual(["lab", "mini"]);
		expect(doc.runners).toEqual([
			{ id: "h-mini", name: "mini", status: "online", relayed: true, version: "1.2.0", local: "mini" },
			{ id: "h-studio", name: "studio", status: "paused", relayed: true, version: null },
		]);
		expect(JSON.stringify(doc)).not.toContain(server.token);
	});

	test("logged out: local hosts only, exit 0, and how to see the runners", async () => {
		const { ctx } = setup(["ls", "--json"], false);
		expect(await hostCommand.run(ctx)).toBe(0);
		const doc = JSON.parse(ctx.stdout.join(""));
		expect(doc.hosts).toHaveLength(1);
		expect(doc.runners).toEqual([]);
		expect(doc.runnersUnavailable).toContain("warden login");
	});

	test("the API failing never fails ls", async () => {
		const { ctx, server } = setup(["ls"]);
		server.hosts = "not a list" as unknown as unknown[];
		expect(await hostCommand.run(ctx)).toBe(0);
		expect(ctx.stdout.join("\n")).toContain("lab");
	});

	test("signed in through warden login (saved credentials, no WARDEN_TOKEN): an API failure says why runners are missing", async () => {
		const { writeCredentials } = await import("../remote/credentials");
		const { ctx, server } = setup(["ls"], false);
		writeCredentials(ctx.env, {
			apiUrl: "https://api.warden.test",
			token: server.token,
			user: { id: "u1", email: "a@b.test" },
			savedAt: 1,
		});
		server.hosts = "not a list" as unknown as unknown[];
		expect(await hostCommand.run(ctx)).toBe(0);
		expect(ctx.stderr.join("\n")).toContain("your organization's runners:");
	});

	test("logged out, text mode: no note about runners (local hosts only)", async () => {
		const { ctx } = setup(["ls"], false);
		expect(await hostCommand.run(ctx)).toBe(0);
		expect(ctx.stderr.join("\n")).not.toContain("your organization's runners");
	});
});

describe("warden host ls with a Warden Mac", () => {
	const ENDS = 1_000_000 + 9 * 60_000;
	const MAC = {
		id: "h-mac",
		name: "warden-mac",
		status: "online",
		provider: "managed",
		os: "darwin",
		managed: { instanceId: "i1", state: "draining" },
		expiresAt: ENDS,
		relayUrl: "wss://relay.warden.test",
	};

	test("shows where the Mac is and the time it has left", async () => {
		const { ctx, server } = setup(["ls"]);
		server.hosts = [...RUNNERS, MAC];
		expect(await hostCommand.run(ctx)).toBe(0);
		const text = ctx.stdout.join("\n");
		expect(text).toMatch(/MAC\s+ENDS IN/);
		expect(text).toMatch(/warden-mac\s+relayed\s+online\s+-\s+-\s+draining\s+9m/);
		expect(text).toMatch(/mini\s+relayed\s+online\s+1\.2\.0\s+-\s+-\s+-/);
	});

	test("with none, the two columns are left out", async () => {
		const { ctx } = setup(["ls"]);
		await hostCommand.run(ctx);
		expect(ctx.stdout.join("\n")).not.toContain("ENDS IN");
	});

	test("--json adds state and endsAt to its row only", async () => {
		const { ctx, server } = setup(["ls", "--json"]);
		server.hosts = [...RUNNERS, MAC];
		await hostCommand.run(ctx);
		const { runners } = JSON.parse(ctx.stdout.join(""));
		expect(runners.at(-1)).toEqual({
			id: "h-mac",
			name: "warden-mac",
			status: "online",
			relayed: true,
			version: null,
			state: "draining",
			endsAt: ENDS,
		});
		expect(Object.keys(runners[0])).not.toContain("state");
	});
});

describe("a Tailscale-only runner", () => {
	const TICKET = `wdt_${"s".repeat(43)}`;
	const relay = { apiUrl: "https://api.warden.test", hostId: "h-mini", network: "tailnet" as const };
	const ticketFile = (ctx: TestContext) => join(String(ctx.env.WARDEN_HOME), "hosts", "tickets", "h-mini.json");
	const saved = (ctx: TestContext) => {
		mkdirSync(join(ticketFile(ctx), ".."), { recursive: true });
		const directUrl = "ws://100.64.0.7:47600";
		writeFileSync(ticketFile(ctx), JSON.stringify({ ticket: TICKET, expiresAt: 1, directUrl, holder: "x" }));
	};

	test("host ls says tailscale, and --json relayed: false; never its address", async () => {
		for (const argv of [["ls"], ["ls", "--json"]]) {
			const { ctx, server } = setup(argv);
			server.hosts = [{ ...RUNNERS[0], network: "tailnet" }];
			putHost(ctx.db, { name: "mini", ssh: { hostname: "relay" }, relay, addedAt: 2 });
			saved(ctx);
			expect(await hostCommand.run(ctx)).toBe(0);
			const text = ctx.stdout.join("\n");
			if (argv.length === 1) expect(text.match(/mini\s+tailscale/g)).toHaveLength(2);
			else expect(JSON.parse(text).runners[0]).toMatchObject({ name: "mini", relayed: false, local: "mini" });
			expect(text).not.toContain("100.64.");
			expect(text).not.toContain("wdt_");
		}
	});

	test("host rm forgets its ticket", async () => {
		const { ctx } = setup(["rm", "mini"]);
		putHost(ctx.db, { name: "mini", ssh: { hostname: "relay" }, relay, addedAt: 2 });
		saved(ctx);
		expect(await hostCommand.run(ctx)).toBe(0);
		expect(existsSync(ticketFile(ctx))).toBe(false);
	});

	test.each([
		["via DERP(syd) in 40ms", /^! path +Tailscale, through its DERP relay syd/m],
		["via 192.168.1.4:41641 in 3ms", /^✓ path +Tailscale, direct/m],
	])("doctor reports the path: %s", async (pong, line) => {
		const { ctx } = setup(["doctor", "mini"]);
		// what the dial learned while the doctor ran must survive the doctor saving the version
		putHost(ctx.db, { name: "mini", ssh: { hostname: "relay" }, relay: { ...relay, network: undefined }, addedAt: 2 });
		saved(ctx);
		const pinged: string[] = [];
		ctx.exec = async (cmd) => {
			if (cmd.includes("ping")) {
				pinged.push(String(cmd.at(-1)));
				return { exitCode: 1, stdout: `pong from mini (100.64.0.7) ${pong}\n`, stderr: "" };
			}
			if (cmd.includes("version")) putHost(ctx.db, { name: "mini", ssh: { hostname: "relay" }, relay, addedAt: 2 });
			return { exitCode: 0, stdout: `{"version":"${VERSION}","ok":true,"findings":[]}`, stderr: "" };
		};
		expect(await hostCommand.run(ctx)).toBe(0);
		const text = [...ctx.stdout, ...ctx.stderr].join("\n");
		expect(text).toMatch(line);
		expect(text).not.toContain("100.64.");
		expect(pinged).toEqual(["100.64.0.7"]);
		expect(getHost(ctx.db, "mini")).toMatchObject({ version: VERSION, relay: { network: "tailnet" } });
	});
});

describe("host doctor on a relayed runner", () => {
	test("a relay failure prints its fixed line, with no marker and no ssh hint", async () => {
		const { relayFailureLine } = await import("../hosts/relay-dial");
		const { ctx } = setup(["doctor", "mini"]);
		ctx.exec = async () => ({ exitCode: 255, stdout: "", stderr: relayFailureLine({ kind: "paused" }) });
		expect(await hostCommand.run(ctx)).toBe(12);
		const text = ctx.stderr.join("\n");
		expect(text).toContain("mini: the runner is paused by an organization admin");
		expect(text).not.toContain("relay[");
		expect(text).not.toContain("ssh could not reach");
	});

	test("another warden version on the runner passes, with both versions shown: a runner updates itself", async () => {
		const { ctx } = setup(["doctor", "mini"]);
		const relay = { apiUrl: "https://api.warden.test", hostId: "h-mini", relayUrl: "wss://relay.warden.test" };
		putHost(ctx.db, { name: "mini", ssh: { hostname: "relay" }, relay, addedAt: 2 });
		ctx.exec = async () => ({ exitCode: 0, stdout: '{"version":"99.0.0","ok":true,"findings":[]}', stderr: "" });
		expect(await hostCommand.run(ctx)).toBe(0);
		expect([...ctx.stdout, ...ctx.stderr].join("\n")).toContain(`99.0.0 (this laptop: ${VERSION})`);
	});
});

describe("the name auto", () => {
	test("host add auto is refused: it picks a runner (claim --host auto)", async () => {
		for (const argv of [
			["add", "auto", "--ssh", "a@b"],
			["add", "auto", "--cloud"],
		]) {
			const { ctx } = setup(argv);
			expect(await hostCommand.run(ctx)).toBe(1);
			expect(ctx.stderr.join("\n")).toContain("auto is reserved");
			expect(getHost(ctx.db, "auto")).toBeUndefined();
		}
	});

	test("host add --cloud keeps the runner's relay URL", async () => {
		const { ctx } = setup(["add", "ci", "--cloud", "--host-id", "h-studio", "--json"]);
		expect(await hostCommand.run(ctx)).toBe(0);
		expect(getHost(ctx.db, "ci")?.relay).toMatchObject({ hostId: "h-studio", relayUrl: "wss://relay.warden.test" });
	});
});
