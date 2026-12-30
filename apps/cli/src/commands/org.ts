import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { readGitFacts } from "@delacour/warden-core/git-facts";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { emit, note, reportError, success, table, warn } from "../output";
import type { ApiError, Organization } from "../remote/api.types";
import { DEFAULT_ACCOUNT, readAccounts, writeAccount } from "../remote/credentials";
import {
	type Link,
	type LinkTarget,
	matchLink,
	normalizeLinkPath,
	normalizeRemote,
	readLinks,
	removeLink,
	upsertLink,
} from "../remote/links";
import { createOrganizationInBrowser, createOrgPage } from "../remote/org-web";
import { type Authed, anonApi, authedApi, NOT_LOGGED_IN } from "../remote/session";
import { login } from "./login";

type Opts = { json?: true; account?: string; path?: string; remote?: true; browser?: boolean };

const SCOPE = "org";

function pinFor(opts: Opts): { account: string } | undefined {
	return opts.account ? { account: opts.account } : undefined;
}

function realpath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

function labelOf(target: LinkTarget): string {
	return target.kind === "path" ? target.path : target.remote;
}

/** `origin` of the checkout at `cwd`, normalised. */
async function originOf(ctx: CommandContext, cwd: string): Promise<string | undefined> {
	const res = await ctx.exec(["git", "remote", "get-url", "origin"], { cwd });
	return res.exitCode === 0 ? normalizeRemote(res.stdout) : undefined;
}

/** What `link` / `unlink` act on: `--remote` = this checkout's origin, else `--path`, else the git toplevel, else cwd. */
async function resolveTarget(ctx: CommandContext, opts: Opts): Promise<Result<LinkTarget>> {
	if (opts.remote && opts.path) return err("pass --path or --remote, not both");
	if (opts.remote) {
		const remote = await originOf(ctx, ctx.cwd);
		return remote ? ok({ kind: "remote", remote }) : err(`no git origin remote in ${ctx.cwd}`);
	}
	const base = opts.path
		? resolve(ctx.cwd, opts.path)
		: ((await readGitFacts(ctx.exec, ctx.cwd, ctx.git))?.toplevel ?? ctx.cwd);
	return ok({ kind: "path", path: normalizeLinkPath(realpath(base)) });
}

async function listOrgs(authed: Authed): Promise<Result<Organization[]>> {
	const orgs = await authed.api.listOrganizations();
	return orgs.success ? ok(orgs.data) : err(orgs.error.message);
}

async function list(ctx: CommandContext, opts: Opts): Promise<number> {
	const authed = authedApi(ctx, pinFor(opts));
	if (!authed.success) return fail(ctx, authed.error);
	const orgs = await listOrgs(authed.data);
	if (!orgs.success) return fail(ctx, orgs.error);
	const effective = authed.data.organization;
	const isActive = (o: Organization): boolean =>
		effective !== undefined && (o.id === effective || o.slug === effective);
	const rows = orgs.data.map((o) => [isActive(o) ? "*" : "", o.slug, o.name, o.id]);
	emit(
		ctx,
		opts.json === true,
		orgs.data.map((o) => ({ ...o, active: isActive(o) })),
		orgs.data.length === 0 ? "no organizations" : table(ctx, ["", "SLUG", "NAME", "ID"], rows),
		{ scope: SCOPE, detail: `${orgs.data.length}` }
	);
	return 0;
}

function fail(ctx: CommandContext, message: string): number {
	reportError(ctx, SCOPE, message);
	return 1;
}

/** Make `<slug|id>` the active organization server-side and remember it with the account's saved login. */
async function use(ctx: CommandContext, target: string, opts: Opts): Promise<number> {
	const authed = authedApi(ctx, pinFor(opts));
	if (!authed.success) return fail(ctx, authed.error);
	const orgs = await listOrgs(authed.data);
	if (!orgs.success) return fail(ctx, orgs.error);
	const org = orgs.data.find((o) => o.slug === target || o.id === target);
	if (!org) return fail(ctx, `no organization ${target} (warden org list)`);
	const set = await authed.data.api.setActiveOrganization(org.id);
	if (!set.success) return fail(ctx, set.error.message);
	if (authed.data.source === "saved") {
		const saved = writeAccount(ctx.env, authed.data.account, { ...authed.data.credentials, organizationId: org.id });
		if (!saved.success) return fail(ctx, saved.error);
	}
	if (opts.json) emit(ctx, true, org, "");
	else success(ctx, `using ${org.name} (${org.slug})`);
	return 0;
}

/** A failed organization list: signs in again at a terminal when the saved session ended, else says what is wrong. */
function listFailure(ctx: CommandContext, authed: Authed, error: ApiError, opts: Opts): Promise<number> | number {
	if (error.kind !== "unauthorized" || authed.source !== "saved") return fail(ctx, error.message);
	const again = `warden login --account ${authed.account}`;
	if (!ctx.ui.interactive || opts.json) return fail(ctx, `${error.message} (session expired? run ${again})`);
	note(ctx, `the login of ${authed.account} ended: signing in again`);
	return login(ctx, { account: authed.account, apiUrl: authed.apiUrl, requireOrg: true, ...browserOpt(opts) });
}

const browserOpt = (opts: Opts) => (opts.browser === false ? { browser: false } : {});

/** Make `org`, the account's first, the session's active one and the one its login is saved with. */
async function adopt(ctx: CommandContext, authed: Authed, org: Organization, opts: Opts): Promise<number> {
	const set = await authed.api.setActiveOrganization(org.id);
	if (!set.success) warn(ctx, `could not make ${org.slug} the active organization: ${set.error.message}`);
	const account = authed.source === "saved" ? authed.account : undefined;
	if (authed.source === "saved") {
		const written = writeAccount(ctx.env, authed.account, { ...authed.credentials, organizationId: org.id });
		if (!written.success) return fail(ctx, written.error);
	}
	const doc = { organization: org, ...(account !== undefined ? { account } : {}), saved: account !== undefined };
	if (opts.json) emit(ctx, true, doc, "");
	else success(ctx, `using ${org.name} (${org.slug})${account !== undefined ? ` for account ${account}` : ""}`);
	return 0;
}

/**
 * `warden org create` with no login to use: sign in as the account named by `--account` or `WARDEN_ACCOUNT`, else
 * `default`. Never over a saved login: that one is for another server, and the person asked for an organization.
 */
async function createLoggedOut(ctx: CommandContext, authError: string, opts: Opts): Promise<number> {
	const saved = readAccounts(ctx.env);
	if (!saved.success) return fail(ctx, saved.error);
	const named = opts.account ?? (ctx.env.WARDEN_ACCOUNT?.trim() || undefined);
	const account = named ?? DEFAULT_ACCOUNT;
	const prior = saved.data?.accounts[account];
	const missing = named !== undefined && prior === undefined;
	if (authError !== NOT_LOGGED_IN && !missing) return fail(ctx, authError);
	if (prior !== undefined) {
		const why = `account ${account} is logged in to ${prior.apiUrl}, and a new login would replace it`;
		return fail(ctx, `${why}; pass another name: warden org create --account <name>`);
	}
	if (!ctx.ui.interactive || opts.json) {
		return fail(
			ctx,
			missing ? `account ${account} is not logged in; run warden login --account ${account}` : authError
		);
	}
	note(ctx, "not logged in: sign in in the browser, create the organization there, then approve this login");
	return login(ctx, { account, requireOrg: true, ...browserOpt(opts) });
}

/**
 * `warden org create`: send a person to the web app, the only place that creates an organization, and take the new one
 * for the account. Not signed in = a login, which gets them one too: the web app asks for an organization before it
 * approves a login. The web app creates a person's first organization only, so an account that has one is told so.
 */
async function create(ctx: CommandContext, opts: Opts): Promise<number> {
	const authed = authedApi(ctx, pinFor(opts));
	if (!authed.success) return createLoggedOut(ctx, authed.error, opts);
	const orgs = await authed.data.api.listOrganizations();
	if (!orgs.success) return listFailure(ctx, authed.data, orgs.error, opts);
	const [first] = orgs.data;
	if (first === undefined) return createFirst(ctx, authed.data, opts);
	if (orgs.data.length === 1 && !savedWith(authed.data, first)) return adopt(ctx, authed.data, first, opts);
	const names = orgs.data.map((o) => o.slug).join(", ");
	return fail(ctx, `already in ${names}: the web app only creates your first organization (warden org use <org>)`);
}

/** Whether `org` is already the one this login is saved with. A `WARDEN_TOKEN` is saved nowhere, so never. */
function savedWith(authed: Authed, org: Organization): boolean {
	return authed.source === "saved" && authed.credentials.organizationId === org.id;
}

/** Signed in, in no organization: open the create page and wait. Without a person there, say where the page is. */
async function createFirst(ctx: CommandContext, authed: Authed, opts: Opts): Promise<number> {
	const { api, apiUrl } = authed;
	const code = await anonApi(ctx, apiUrl).deviceCode();
	if (!code.success) return fail(ctx, `${apiUrl}: ${code.error.message}`);
	const page = createOrgPage(code.data.verificationUri);
	if (page === undefined) return fail(ctx, "create it in the web app, then run warden org create again");
	const email = authed.source === "saved" ? authed.credentials.user.email : undefined;
	if (!ctx.ui.interactive || opts.json) {
		const who = email === undefined ? "" : ` signed in as ${email}`;
		return fail(ctx, `a person creates it at ${page}${who}; then run warden org create again`);
	}
	const result = await createOrganizationInBrowser(ctx, api, {
		page,
		...(email !== undefined ? { email } : {}),
		...browserOpt(opts),
	});
	return result.kind === "created" ? adopt(ctx, authed, result.organization, opts) : fail(ctx, result.message);
}

/** `warden org link [org]`: bind a directory (or git remote) to an account + org. */
async function link(ctx: CommandContext, orgArg: string | undefined, opts: Opts): Promise<number> {
	const authed = authedApi(ctx, pinFor(opts));
	if (!authed.success) return fail(ctx, authed.error);
	if (authed.data.source !== "saved") return fail(ctx, "org link needs a saved account (warden login)");
	const account = authed.data.account;
	const orgs = await listOrgs(authed.data);
	if (!orgs.success) return fail(ctx, orgs.error);

	let wanted = orgArg;
	if (wanted === undefined) {
		if (!ctx.ui.interactive || opts.json) return fail(ctx, "pass an organization: warden org link <org>");
		const choice = await ctx.ui.select(
			"Link to which organization?",
			orgs.data.map((o) => ({ value: o.slug, label: o.name, hint: o.slug }))
		);
		if (choice === undefined) {
			ctx.ui.cancelled("Aborted.");
			return 1;
		}
		wanted = choice;
	}
	const org = orgs.data.find((o) => o.slug === wanted || o.id === wanted);
	if (!org) return fail(ctx, `not a member of ${wanted} (warden org list --account ${account})`);

	const target = await resolveTarget(ctx, opts);
	if (!target.success) return fail(ctx, target.error);
	const entry: Link = { ...target.data, account, organizationId: org.id, orgSlug: org.slug, createdAt: ctx.now() };
	const saved = upsertLink(ctx.env, entry);
	if (!saved.success) return fail(ctx, saved.error);
	if (opts.json) emit(ctx, true, entry, "");
	else success(ctx, `linked ${labelOf(entry)} → ${org.name} (${org.slug}) as ${account}`);
	return 0;
}

async function unlink(ctx: CommandContext, opts: Opts): Promise<number> {
	const target = await resolveTarget(ctx, opts);
	if (!target.success) return fail(ctx, target.error);
	const removed = removeLink(ctx.env, target.data);
	if (!removed.success) return fail(ctx, removed.error);
	if (!removed.data.removed) return fail(ctx, `no link for ${labelOf(target.data)} (warden org links)`);
	if (opts.json) emit(ctx, true, { removed: true, target: target.data }, "");
	else success(ctx, `unlinked ${labelOf(target.data)}`);
	return 0;
}

async function links(ctx: CommandContext, opts: Opts): Promise<number> {
	const all = readLinks(ctx.env);
	if (!all.success) return fail(ctx, all.error);
	const cwd = realpath(ctx.cwd);
	const remote = all.data.some((l) => l.kind === "remote") ? await originOf(ctx, cwd) : undefined;
	const active = matchLink(all.data, { cwd, ...(remote ? { remote } : {}) });
	const rows = all.data.map((l) => [l === active ? "*" : "", labelOf(l), l.orgSlug, l.account]);
	emit(
		ctx,
		opts.json === true,
		all.data.map((l) => ({ ...l, active: l === active })),
		all.data.length === 0 ? "no links (warden org link <org>)" : table(ctx, ["", "TARGET", "ORG", "ACCOUNT"], rows),
		{ scope: SCOPE, detail: `${all.data.length} links` }
	);
	return 0;
}

export const orgCommand = defineCommand({
	name: "org",
	group: "Account",
	summary: "list, create or switch warden cloud organizations, or link directories to one",
	register: (cmd, ctx, done) => {
		const accountHelp = "saved account (default: the one for this directory)";
		cmd
			.command("list", { isDefault: true })
			.description("list your organizations (the default)")
			.option("--account <name>", accountHelp)
			.option("--json", "machine-readable output")
			.action(async (opts) => done(await list(ctx, opts)));
		cmd
			.command("use")
			.description("switch the active organization (remote devices are billed to it)")
			.argument("<org>", "organization slug or id")
			.option("--account <name>", accountHelp)
			.option("--json", "machine-readable output")
			.action(async (target, opts) => done(await use(ctx, target, opts)));
		cmd
			.command("create")
			.description("create your organization in the browser, signing in first if needed, and use it")
			.option("--no-browser", "print the page instead of opening it")
			.option("--account <name>", accountHelp)
			.option("--json", "machine-readable output")
			.action(async (opts) => done(await create(ctx, opts)));
		cmd
			.command("link")
			.description("bill remote devices claimed in this directory (or repo remote) to an organization")
			.argument("[org]", "organization slug or id (asks when omitted)")
			.option("--account <name>", accountHelp)
			.option("--path <dir>", "directory to link (default: the git toplevel, else the current directory)")
			.option("--remote", "link this checkout's git origin instead of a directory")
			.option("--json", "machine-readable output")
			.action(async (org, opts) => done(await link(ctx, org, opts)));
		cmd
			.command("unlink")
			.description("remove the link for this directory (or repo remote)")
			.option("--path <dir>", "directory to unlink (default: the git toplevel, else the current directory)")
			.option("--remote", "unlink this checkout's git origin")
			.option("--json", "machine-readable output")
			.action(async (opts) => done(await unlink(ctx, opts)));
		cmd
			.command("links")
			.description("list directory and remote links; * marks the one governing this directory")
			.option("--json", "machine-readable output")
			.action(async (opts) => done(await links(ctx, opts)));
	},
});
