import { afterEach, describe, expect, test } from "bun:test";
import { getHost, putHost } from "@delacour/warden-core/hosts/registry";
import { type FakeServer, fakeServer } from "../remote/api.testing";
import { type TestContext, testContext } from "../testing";
import { hostCommand } from "./host";

/** `warden host ls` with the organization's runners, and the name `auto`. */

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
