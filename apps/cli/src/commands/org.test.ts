import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FakeServer, fakeServer } from "../remote/api.testing";
import { readAccounts, writeAccount } from "../remote/credentials";
import { readLinks, upsertLink } from "../remote/links";
import { authedApi } from "../remote/session";
import { fakeExec, scriptedUi, type TestContext, testContext } from "../testing";
import { claimCommand } from "./claim";
import { orgCommand } from "./org";

let ctx: TestContext | undefined;
let scratch: string | undefined;
afterEach(() => {
	ctx?.cleanup();
	ctx = undefined;
	if (scratch) rmSync(scratch, { recursive: true, force: true });
	scratch = undefined;
});

function repoDirs(): { repo: string; sub: string } {
	scratch = realpathSync(mkdtempSync(join(tmpdir(), "warden-org-")));
	const repo = join(scratch, "repo");
	const sub = join(repo, "packages", "app");
	mkdirSync(sub, { recursive: true });
	return { repo, sub };
}

function seed(c: TestContext, server: FakeServer, name = "work", organizationId = "o1"): void {
	const saved = writeAccount(c.env, name, {
		apiUrl: "https://api.test",
		token: server.token,
		user: { id: "u1", email: `${name}@acme.test` },
		organizationId,
		savedAt: 1,
	});
	expect(saved.success).toBe(true);
}

function setup(server: FakeServer, overrides: Parameters<typeof testContext>[1] = {}): TestContext {
	ctx = testContext([], { fetch: server.fetch, sleep: async () => {}, ...overrides });
	ctx.env = { ...ctx.env, WARDEN_API_URL: "https://api.test" };
	seed(ctx, server);
	return ctx;
}

function run(c: TestContext, ...argv: string[]): Promise<number> {
	c.argv = argv;
	c.stdout.length = 0;
	c.stderr.length = 0;
	return orgCommand.run(c);
}

const stdoutJson = (c: TestContext): unknown => JSON.parse(c.stdout.join("\n"));

describe("warden org list", () => {
	test("marks the effective org, which a link can override", async () => {
		const server = fakeServer();
		const c = setup(server);
		expect(await run(c, "list", "--json")).toBe(0);
		expect(stdoutJson(c)).toEqual([
			{ id: "o1", name: "Acme", slug: "acme", active: true },
			{ id: "o2", name: "Side", slug: "side", active: false },
		]);
		upsertLink(c.env, {
			kind: "path",
			path: realpathSync(c.cwd),
			account: "work",
			organizationId: "o2",
			orgSlug: "side",
			createdAt: 1,
		});
		expect(await run(c, "list", "--json")).toBe(0);
		expect(stdoutJson(c)).toMatchObject([{ active: false }, { id: "o2", active: true }]);
	});

	test("marks nothing when no org resolves", async () => {
		const server = fakeServer();
		const c = setup(server);
		const accounts = readAccounts(c.env);
		if (!accounts.success || !accounts.data) throw new Error("no accounts");
		const { organizationId: _drop, ...bare } = accounts.data.accounts.work ?? ({} as never);
		writeAccount(c.env, "work", bare as never);
		expect(await run(c, "list", "--json")).toBe(0);
		expect(stdoutJson(c)).toMatchObject([{ active: false }, { active: false }]);
	});
});

describe("warden org use", () => {
	test("switches the org and saves it on the resolved account", async () => {
		const server = fakeServer();
		const c = setup(server);
		expect(await run(c, "use", "side")).toBe(0);
		expect(server.calls.at(-1)).toMatchObject({
			path: "/api/auth/organization/set-active",
			body: { organizationId: "o2" },
		});
		const accounts = readAccounts(c.env);
		expect(accounts.success && accounts.data?.accounts.work?.organizationId).toBe("o2");
		expect(await run(c, "use", "nope")).toBe(1);
	});

	test("--account targets another saved account", async () => {
		const server = fakeServer();
		const c = setup(server);
		seed(c, server, "personal", "o1");
		expect(await run(c, "use", "side", "--account", "personal")).toBe(0);
		const accounts = readAccounts(c.env);
		if (!accounts.success || !accounts.data) throw new Error("no accounts");
		expect(accounts.data.accounts.personal?.organizationId).toBe("o2");
		expect(accounts.data.accounts.work?.organizationId).toBe("o1");
		expect(await run(c, "use", "side", "--account", "ghost")).toBe(1);
		expect(c.stderr.join("\n")).toContain("ghost");
	});
});

describe("warden org link / unlink / links", () => {
	test("link defaults to the git toplevel, and later commands in a subdir send the linked org", async () => {
		const server = fakeServer();
		const { repo, sub } = repoDirs();
		const c = setup(server);
		c.cwd = sub;
		c.git.store(sub, { toplevel: repo, commonDir: join(repo, ".git"), branch: "main" });
		expect(await run(c, "link", "side")).toBe(0);
		expect(c.stderr.join("\n") + c.stdout.join("\n")).toContain(`linked ${repo} → Side (side) as work`);
		expect(readLinks(c.env)).toMatchObject({
			success: true,
			data: [{ kind: "path", path: repo, account: "work", organizationId: "o2", orgSlug: "side" }],
		});

		const authed = authedApi(c);
		expect(authed.success && authed.data.organization).toBe("o2");
		server.calls.length = 0;
		expect(await run(c, "list", "--json")).toBe(0);
		expect(server.calls.every((call) => call.organization === "o2")).toBe(true);
		expect(stdoutJson(c)).toMatchObject([{ active: false }, { id: "o2", active: true }]);
	});

	test("link falls back to cwd outside git, honours --path, and --json prints the link", async () => {
		const server = fakeServer();
		const { repo } = repoDirs();
		const c = setup(server);
		expect(await run(c, "link", "acme", "--path", `${repo}/`, "--json")).toBe(0);
		expect(stdoutJson(c)).toMatchObject({ kind: "path", path: repo, orgSlug: "acme", organizationId: "o1" });
		expect(await run(c, "link", "o2")).toBe(0);
		const links = readLinks(c.env);
		expect(links.success && links.data.map((l) => l.kind === "path" && l.path).sort()).toEqual(
			[realpathSync(c.cwd), repo].sort()
		);
	});

	test("link --remote uses the normalized origin", async () => {
		const server = fakeServer();
		const c = setup(server, {
			exec: fakeExec([["git remote get-url origin", { stdout: "git@GitHub.com:a/b.git\n" }]]),
		});
		expect(await run(c, "link", "side", "--remote")).toBe(0);
		expect(readLinks(c.env)).toMatchObject({ data: [{ kind: "remote", remote: "github.com/a/b", orgSlug: "side" }] });
	});

	test("link --remote without an origin fails", async () => {
		const c = setup(fakeServer(), { exec: fakeExec([["git remote get-url origin", { exitCode: 2 }]]) });
		expect(await run(c, "link", "side", "--remote")).toBe(1);
		expect(c.stderr.join("\n")).toContain("origin");
	});

	test("link rejects an org the account is not a member of", async () => {
		const c = setup(fakeServer());
		expect(await run(c, "link", "stranger")).toBe(1);
		expect(c.stderr.join("\n")).toContain("not a member of stranger (warden org list --account work)");
		expect(readLinks(c.env)).toEqual({ success: true, data: [] });
	});

	test("link needs a saved account, not WARDEN_TOKEN", async () => {
		const server = fakeServer();
		ctx = testContext([], { fetch: server.fetch });
		ctx.env = { ...ctx.env, WARDEN_API_URL: "https://api.test", WARDEN_TOKEN: server.token };
		expect(await run(ctx, "link", "acme")).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("org link needs a saved account (warden login)");
	});

	test("link --account links for that account", async () => {
		const server = fakeServer();
		const c = setup(server);
		seed(c, server, "personal", "o1");
		expect(await run(c, "link", "side", "--account", "personal")).toBe(0);
		expect(readLinks(c.env)).toMatchObject({ data: [{ account: "personal", orgSlug: "side" }] });
	});

	test("no org argument: interactive picks from a list, cancel aborts", async () => {
		const server = fakeServer();
		const c = setup(server, { ui: scriptedUi({ interactive: true, select: ["side", undefined] }) });
		expect(await run(c, "link")).toBe(0);
		expect(readLinks(c.env)).toMatchObject({ data: [{ orgSlug: "side" }] });
		expect(await run(c, "link")).toBe(1);
		const events = (c.ui as ReturnType<typeof scriptedUi>).events;
		expect(events.some((e) => e.startsWith("select:"))).toBe(true);
		expect(events).toContain("cancelled: Aborted.");
	});

	test("no org argument: non-interactive and --json fail with the hint", async () => {
		const c = setup(fakeServer());
		expect(await run(c, "link")).toBe(1);
		expect(c.stderr.join("\n")).toContain("pass an organization: warden org link <org>");
		const interactive = setup(fakeServer(), { ui: scriptedUi({ interactive: true, select: ["side"] }) });
		expect(await run(interactive, "link", "--json")).toBe(1);
		expect(interactive.stderr.join("\n")).toContain("pass an organization");
	});

	test("unlink removes the link, a second unlink fails", async () => {
		const server = fakeServer();
		const { repo } = repoDirs();
		const c = setup(server);
		await run(c, "link", "side", "--path", repo);
		expect(await run(c, "unlink", "--path", repo)).toBe(0);
		expect(readLinks(c.env)).toEqual({ success: true, data: [] });
		expect(await run(c, "unlink", "--path", repo)).toBe(1);
		expect(c.stderr.join("\n")).toContain(`no link for ${repo} (warden org links)`);
	});

	test("unlink --remote", async () => {
		const server = fakeServer();
		const c = setup(server, {
			exec: fakeExec([["git remote get-url origin", { stdout: "https://github.com/a/b.git\n" }]]),
		});
		await run(c, "link", "side", "--remote");
		expect(await run(c, "unlink", "--remote", "--json")).toBe(0);
		expect(readLinks(c.env)).toEqual({ success: true, data: [] });
	});

	test("links marks the one matching cwd", async () => {
		const server = fakeServer();
		const { repo, sub } = repoDirs();
		const c = setup(server);
		await run(c, "link", "side", "--path", repo);
		await run(c, "link", "acme", "--path", join(repo, "elsewhere"));
		c.cwd = sub;
		expect(await run(c, "links", "--json")).toBe(0);
		const out = stdoutJson(c) as Array<{ path: string; active: boolean }>;
		expect(out.map((l) => [l.path, l.active])).toEqual(
			expect.arrayContaining([
				[repo, true],
				[join(repo, "elsewhere"), false],
			])
		);
		expect(await run(c, "links")).toBe(0);
		const text = c.stdout.join("\n");
		expect(text).toContain("TARGET");
		expect(text).toMatch(new RegExp(`\\*\\s+${repo}\\s+side\\s+work`));
	});

	test("links with none prints a hint", async () => {
		const c = setup(fakeServer());
		expect(await run(c, "links")).toBe(0);
		expect(c.stdout.join("\n")).toContain("no links");
	});
});

describe("warden claim --remote billing note", () => {
	test("names the org, account and why", async () => {
		const server = fakeServer();
		const { repo } = repoDirs();
		const c = setup(server);
		await run(c, "link", "side", "--path", repo);
		c.cwd = repo;
		c.env = { ...c.env, WARDEN_SESSION_ID: "s1" };
		c.argv = ["ios", "--remote"];
		expect(await claimCommand.run(c)).toBe(0);
		expect(c.stderr.join("\n")).toContain(`billing o2 (work, via ${repo})`);
		expect(server.calls.find((call) => call.method === "POST" && call.path === "/v1/devices")?.organization).toBe("o2");
	});

	test("--json adds account, organization and via", async () => {
		const server = fakeServer();
		const c = setup(server);
		c.env = { ...c.env, WARDEN_SESSION_ID: "s1" };
		c.argv = ["ios", "--remote", "--json"];
		expect(await claimCommand.run(c)).toBe(0);
		expect(stdoutJson(c)).toMatchObject({ account: "work", organization: "o1", via: "account" });
	});
});

describe("warden org create", () => {
	const PAGE = "https://app.test/welcome";
	const ACME = { id: "o1", name: "Acme Mobile", slug: "acme-mobile" };
	const created = (server: FakeServer) =>
		server.calls.some((x) => x.path === "/api/auth/organization/create" || x.path.endsWith("/check-slug"));

	/** Signed in as `work`, in no organization; `appearsAfter` = the poll of the list that first has the new one. */
	function noOrg(o: { appearsAfter?: number; orgs?: FakeServer["orgs"] } = {}) {
		const server = fakeServer({ orgs: o.orgs ?? [] });
		const opened: string[][] = [];
		const c = setup(server, { os: "darwin", exec: fakeExec([["open", {}]], opened) });
		expect(
			writeAccount(c.env, "work", {
				apiUrl: "https://api.test",
				token: server.token,
				user: { id: "u1", email: "work@acme.test" },
				savedAt: 1,
			}).success
		).toBe(true);
		let clock = 0;
		let lists = 0;
		c.now = () => clock;
		c.sleep = async (ms) => {
			clock += ms;
			lists += 1;
			if (lists === o.appearsAfter) server.orgs.push(ACME);
		};
		c.ui = scriptedUi({ interactive: true });
		return { c, server, opened };
	}

	const savedOrg = (c: TestContext) => {
		const saved = readAccounts(c.env);
		return saved.success ? saved.data?.accounts.work?.organizationId : undefined;
	};

	test("opens the web app's page, waits for the organization and makes it the account's", async () => {
		const { c, server, opened } = noOrg({ appearsAfter: 3 });
		expect(await run(c, "create")).toBe(0);
		expect(opened).toEqual([["open", PAGE]]);
		expect(c.stderr.join("\n")).toContain("work@acme.test");
		expect(c.stderr.join("\n")).toContain("using Acme Mobile (acme-mobile)");
		expect(savedOrg(c)).toBe("o1");
		expect(server.calls.find((x) => x.path.endsWith("/set-active"))?.body).toEqual({ organizationId: "o1" });
		expect(created(server)).toBe(false);
	});

	test("--no-browser prints the page and still waits", async () => {
		const { c, opened } = noOrg({ appearsAfter: 1 });
		expect(await run(c, "create", "--no-browser")).toBe(0);
		expect(opened).toEqual([]);
		expect(c.stderr.join("\n")).toContain(`Open ${PAGE}`);
		expect(savedOrg(c)).toBe("o1");
	});

	test("nobody creates one: gives up after a while, says how to go on", async () => {
		const { c } = noOrg();
		expect(await run(c, "create")).toBe(1);
		expect(c.stderr.join("\n")).toContain("run warden org create again");
		expect(savedOrg(c)).toBeUndefined();
	});

	test("with no person at a terminal it opens and waits for nothing: exit 1 with the page", async () => {
		for (const argv of [["create"], ["create", "--json"]]) {
			const { c, opened } = noOrg();
			c.ui = scriptedUi({ interactive: argv.includes("--json") });
			expect(await run(c, ...argv)).toBe(1);
			expect(opened).toEqual([]);
			expect(c.stderr.join("\n")).toContain(PAGE);
			c.cleanup();
		}
		ctx = undefined;
	});

	test("created since: a second run takes the organization, with or without a terminal", async () => {
		const { c, opened } = noOrg({ orgs: [ACME] });
		c.ui = scriptedUi();
		expect(await run(c, "create", "--json")).toBe(0);
		expect(stdoutJson(c)).toEqual({ organization: ACME, account: "work", saved: true });
		expect(opened).toEqual([]);
		expect(savedOrg(c)).toBe("o1");
	});

	test("an account that has an organization: the web app would only show its dashboard, so nothing is opened", async () => {
		const c = setup(fakeServer());
		c.ui = scriptedUi({ interactive: true });
		expect(await run(c, "create")).toBe(1);
		expect(c.stderr.join("\n")).toContain("already in acme, side");
	});

	test("not signed in: the login does it all, as the web app asks for an organization before it approves", async () => {
		const server = fakeServer({ orgs: [ACME] });
		const opened: string[][] = [];
		ctx = testContext([], {
			fetch: server.fetch,
			sleep: async () => {},
			os: "darwin",
			exec: fakeExec([["open", {}]], opened),
		});
		ctx.env = { ...ctx.env, WARDEN_API_URL: "https://api.test" };
		ctx.ui = scriptedUi({ interactive: true });
		expect(await run(ctx, "create")).toBe(0);
		expect(opened.filter(([bin]) => bin === "open")).toEqual([["open", "https://app.test/device?user_code=WXYZ-1234"]]);
		const saved = readAccounts(ctx.env);
		expect(saved.success && saved.data?.accounts.default?.organizationId).toBe("o1");
	});

	test("not signed in with --account: the login is saved as that account", async () => {
		const server = fakeServer({ orgs: [ACME] });
		ctx = testContext([], { fetch: server.fetch, sleep: async () => {} });
		ctx.env = { ...ctx.env, WARDEN_API_URL: "https://api.test" };
		ctx.ui = scriptedUi({ interactive: true });
		expect(await run(ctx, "create", "--account", "work", "--no-browser")).toBe(0);
		const saved = readAccounts(ctx.env);
		expect(saved.success && Object.keys(saved.data?.accounts ?? {})).toEqual(["work"]);
	});

	test("a saved login that ended signs in again as the same account; without a terminal it says to", async () => {
		const { c, server } = noOrg();
		const real = server.fetch;
		server.orgs.push(ACME);
		let ended = true;
		c.fetch = async (input, init) => {
			if (new URL(input).pathname === "/api/auth/device/token") ended = false;
			return ended && new URL(input).pathname === "/api/auth/organization/list"
				? new Response(JSON.stringify({ message: "no session" }), { status: 401 })
				: real(input, init);
		};
		c.ui = scriptedUi();
		expect(await run(c, "create")).toBe(1);
		expect(c.stderr.join("\n")).toContain("warden login --account work");
		c.ui = scriptedUi({ interactive: true });
		expect(await run(c, "create")).toBe(0);
		expect(savedOrg(c)).toBe("o1");
	});

	test("created since, with WARDEN_TOKEN: the second run takes it too, saved nowhere", async () => {
		const server = fakeServer({ orgs: [ACME] });
		ctx = testContext([], { fetch: server.fetch });
		ctx.env = { ...ctx.env, WARDEN_API_URL: "https://api.test", WARDEN_TOKEN: server.token };
		expect(await run(ctx, "create", "--json")).toBe(0);
		expect(stdoutJson(ctx)).toEqual({ organization: ACME, saved: false });
		expect(readAccounts(ctx.env)).toEqual({ success: true, data: undefined });
	});

	test("an account saved with an organization it is no longer in takes its only one", async () => {
		const { c, server } = noOrg({ orgs: [ACME] });
		seed(c, server, "work", "gone");
		expect(await run(c, "create")).toBe(0);
		expect(savedOrg(c)).toBe("o1");
	});

	/** Not logged in, at a terminal, for a person in no organization. */
	function loggedOut(o: { confirm?: boolean[]; orgs?: FakeServer["orgs"] } = {}) {
		const server = fakeServer({ orgs: o.orgs ?? [] });
		server.me = { ...server.me, organization: null };
		const c = testContext([], { fetch: server.fetch });
		ctx = c;
		c.env = { ...c.env, WARDEN_API_URL: "https://api.test" };
		let clock = 0;
		c.now = () => clock;
		c.sleep = async (ms) => {
			clock += ms;
		};
		c.ui = scriptedUi({ interactive: true, confirm: o.confirm ?? [] });
		return { c, server };
	}

	const accountsOf = (c: TestContext) => {
		const saved = readAccounts(c.env);
		if (!saved.success) throw new Error(saved.error);
		return saved.data?.accounts ?? {};
	};

	test("the login ends without an organization (declined, or nobody created one): exit 1, login kept", async () => {
		for (const confirm of [[false], [true]]) {
			const { c } = loggedOut({ confirm });
			expect(await run(c, "create", "--no-browser")).toBe(1);
			expect(c.stderr.join("\n")).toContain("run warden org create again");
			expect(Object.keys(accountsOf(c))).toEqual(["default"]);
			c.cleanup();
		}
		ctx = undefined;
	});

	test.each([
		{ by: "--account", argv: ["--account", "work"], env: {}, others: ["personal"] },
		{ by: "WARDEN_ACCOUNT", argv: [], env: { WARDEN_ACCOUNT: "work" }, others: ["personal"] },
		{ by: "WARDEN_ACCOUNT, nothing saved", argv: [], env: { WARDEN_ACCOUNT: "work" }, others: [] },
	])("an account that is not logged in is logged in under its name: $by", async ({ argv, env, others }) => {
		const { c, server } = loggedOut({ orgs: [ACME] });
		for (const name of others) seed(c, server, name, "o9");
		c.env = { ...c.env, ...env };
		expect(await run(c, "create", "--no-browser", ...argv)).toBe(0);
		expect(Object.keys(accountsOf(c)).sort()).toEqual([...others, "work"]);
		expect(accountsOf(c).work?.organizationId).toBe("o1");
	});

	test("an account that is not logged in, without a terminal: says how to log it in", async () => {
		const { c, server } = loggedOut();
		seed(c, server, "personal", "o9");
		c.ui = scriptedUi();
		expect(await run(c, "create", "--account", "work")).toBe(1);
		expect(c.stderr.join("\n")).toContain("account work is not logged in; run warden login --account work");
	});

	test("never replaces a login saved for another server: asks for a name, with or without a terminal", async () => {
		for (const interactive of [true, false]) {
			const { c, server } = loggedOut({ orgs: [ACME] });
			seed(c, server, "default", "o9");
			const before = accountsOf(c);
			c.env = { ...c.env, WARDEN_API_URL: "https://staging.test" };
			c.ui = scriptedUi({ interactive });
			expect(await run(c, "create", "--no-browser")).toBe(1);
			expect(c.stderr.join("\n")).toContain("account default is logged in to https://api.test");
			expect(c.stderr.join("\n")).toContain("--account <name>");
			expect(server.calls).toEqual([]);
			expect(accountsOf(c)).toEqual(before);
			if (interactive) {
				expect(await run(c, "create", "--no-browser", "--account", "staging")).toBe(0);
				expect(accountsOf(c).default).toEqual(before.default);
				expect(accountsOf(c).staging?.apiUrl).toBe("https://staging.test");
			}
			c.cleanup();
		}
		ctx = undefined;
	});

	test("not signed in and no terminal: says to log in", async () => {
		const server = fakeServer();
		ctx = testContext([], { fetch: server.fetch });
		expect(await run(ctx, "create")).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("warden login");
	});
});
