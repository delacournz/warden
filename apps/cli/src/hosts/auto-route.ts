import { CLAIM_ERRORS } from "@delacour/warden-core/claim-errors";
import { listHosts } from "@delacour/warden-core/hosts/registry";
import type { CommandContext } from "../context";
import { note, reportError } from "../output";
import { canPrompt } from "../physical-pick";
import { openBrowser } from "../remote/browser";
import { DEFAULT_API_URL } from "../remote/credentials";
import { authContext, authedApi } from "../remote/session";
import type { Choice } from "../ui";
import { acquireHost, type ReplaceHost, replaceMac } from "./acquire-host";
import { AUTO_HOST } from "./cloud";
import { type AutoHostError, type ResolvedHost, reportAutoHostFailure, resolveAutoHost } from "./remote";

/**
 * `warden claim ios` on a machine that cannot run iOS simulators (Linux, WSL2, Windows): the claim goes to one of the
 * organization's runners with no `--host`, else to a Warden Mac. What is missing is offered at a terminal (sign in, set
 * up a runner, rent a hosted simulator where no Warden Mac is to be had) and the claim then carries on; without one it is
 * a coded failure whose hint names the ways on.
 */

/**
 * `picked`: warden chose the host and has just seen that it takes claims; `replace` as in `CommandHost`. `toHosted`
 * (`--remote`): whether the claim that failed there goes to a hosted simulator, asked once it has.
 */
export type HostRoute = {
	kind: "host";
	name: string;
	picked?: { replace: ReplaceHost; toHosted?: () => boolean };
};
export type Route = HostRoute | { kind: "remote" } | { kind: "failed"; code: number };

/** `count`: how many devices are asked for; a hosted one is rented one at a time. `waitMs`: see `AcquireOptions` */
export type RouteOpts = { json?: boolean | undefined; count: number; waitMs?: number | undefined };

const POLL_MS = 5000;
/** an enrollment code lasts 15 min; the rest is for installing warden on the Mac */
const SETUP_WAIT_MS = 20 * 60_000;
const NEEDS_MAC = "iOS simulators need a Mac";

/** What to run on the Mac. A code works only on the API that made it, and a fresh Mac has no login to take that from. */
function enrollCommand(ctx: CommandContext): string {
	const command = "npm i -g @delacour/warden && warden host enroll";
	const auth = authContext(ctx);
	const api = auth.success ? auth.data.apiUrl.replace(/\/+$/, "") : DEFAULT_API_URL;
	return api === DEFAULT_API_URL ? command : `${command} --api ${api}`;
}

/** The runner this claim goes to, the hosted device a person chose instead, or the exit code of why there is neither. */
export async function routeIosClaim(ctx: CommandContext, opts: RouteOpts): Promise<Route> {
	const ask = canPrompt(ctx, opts);
	const auth = authContext(ctx);
	// a login that cannot be read or used: signing in again may not fix it, so its own message is the answer
	if (!auth.success) return unknownRunner(ctx, `${NEEDS_MAC}: ${auth.error}`, sshHostHint(ctx));
	if (auth.data.kind !== "none") return routeSignedIn(ctx, ask, opts);
	const wanted =
		ask && (await ctx.ui.confirm(`${NEEDS_MAC}. Sign in to use one of your organization's runners?`, true));
	if (!wanted) {
		const signIn = "sign in with warden login to use your organization's runners";
		return unknownRunner(ctx, `${NEEDS_MAC}, and you are not logged in`, [signIn, ...sshHostHint(ctx)]);
	}
	const { login } = await import("../commands/login");
	const code = await login(ctx, {});
	return code === 0 ? routeSignedIn(ctx, ask, opts) : { kind: "failed", code };
}

/** Macs this machine reaches over ssh: they need no login and no runner. */
function sshHosts(ctx: CommandContext): string[] {
	return listHosts(ctx.store()).flatMap((h) => (h.relay === undefined ? [h.name] : []));
}

function sshHostHint(ctx: CommandContext): string[] {
	const names = sshHosts(ctx);
	return names.length === 0
		? []
		: [`or use a host you added: ${names.map((n) => `warden claim ios --host ${n}`).join(", ")}`];
}

/** `HOST_UNKNOWN`: whose runners to look among is not known. */
function unknownRunner(ctx: CommandContext, message: string, hints: readonly string[]): Route {
	const hint = hints.length > 0 ? hints.join("; ") : "warden whoami shows the login this directory uses";
	reportError(ctx, "claim", message, { code: "HOST_UNKNOWN", hint });
	note(ctx, hint);
	return { kind: "failed", code: CLAIM_ERRORS.HOST_UNKNOWN.exit };
}

/** The runners are an organization's, so an account with none is refused them: signing in again would not help. */
async function hasNoOrganization(ctx: CommandContext): Promise<boolean> {
	const authed = authedApi(ctx);
	const me = authed.success ? await authed.data.api.me() : undefined;
	return me?.success === true && me.data.organization === null;
}

async function routeSignedIn(ctx: CommandContext, ask: boolean, opts: RouteOpts): Promise<Route> {
	const found = await acquireHost(ctx, AUTO_HOST, "ios", opts);
	if (found.success) return usingRunner(ctx, found.data, opts);
	if (found.error.why === "unlisted" && (await hasNoOrganization(ctx))) {
		const create = "create one with warden org create <name>, or ask to be invited to your team's";
		return unknownRunner(ctx, `${NEEDS_MAC}, and you are in no organization yet`, [create, ...sshHostHint(ctx)]);
	}
	if (found.error.why !== "no-runners") return failedRoute(ctx, found.error);
	const options = await setupOptions(ctx, opts.count, found.error.notOffered === true);
	if (!ask) return reportNoRunner(ctx, options, opts);
	const hosts = sshHosts(ctx).map((name) => ({ value: `host:${name}` as const, name }));
	const choices: Choice<"setup" | "remote" | `host:${string}`>[] = [
		...hosts.map(({ value, name }) => ({ value, label: `Use ${name}`, hint: "a Mac you added over ssh" })),
		{ value: "setup", label: "Set up a Mac as a runner", hint: "one time, then every claim uses it" },
		...(options.rent !== undefined
			? [{ value: "remote" as const, label: "Rent a hosted simulator now", hint: options.rent }]
			: []),
	];
	const choice = await ctx.ui.select(`${NEEDS_MAC}, and your organization has no runner you can use yet`, choices);
	const host = hosts.find((h) => h.value === choice);
	if (host !== undefined) return { kind: "host", name: host.name };
	switch (choice) {
		case "setup":
			return setUpRunner(ctx, options, opts);
		case "remote":
			return { kind: "remote" };
		default:
			ctx.ui.cancelled("Aborted.");
			return { kind: "failed", code: 1 };
	}
}

function usingRunner(ctx: CommandContext, { host }: ResolvedHost, opts: RouteOpts): Route {
	const what = host.managed === true ? "Warden Mac" : "your organization's runner";
	note(ctx, `${NEEDS_MAC}: using ${what} ${host.name}`);
	return { kind: "host", name: host.name, picked: { replace: replaceMac(ctx, opts) } };
}

function failedRoute(ctx: CommandContext, error: AutoHostError): Route {
	return { kind: "failed", code: reportAutoHostFailure(ctx, "claim", error) };
}

type SetupOptions = {
	/** the web page that adds a runner */
	page?: string;
	/** what a hosted simulator costs; undefined = this claim cannot be one */
	rent?: string;
};

/** Best effort: a failed call only leaves out the link or the hosted offer (`rentable`: claims still have one to rent). */
async function setupOptions(ctx: CommandContext, count: number, rentable: boolean): Promise<SetupOptions> {
	const authed = authedApi(ctx);
	if (!authed.success) return {};
	const [me, billing] = await Promise.all([authed.data.api.me(), authed.data.api.getBilling()]);
	if (!me.success || me.data.organization === null || !billing.success) return {};
	const { organization, remote } = me.data;
	const page = addRunnerPage(billing.data.billingUrl, organization.slug);
	const { ratePerMinuteUsd, balanceUsd } = billing.data;
	return {
		...(page !== undefined ? { page } : {}),
		...(rentable && remote?.state === "connected" && count === 1
			? { rent: `$${ratePerMinuteUsd.toFixed(2)}/min from ${organization.name}'s $${balanceUsd.toFixed(2)} credit` }
			: {}),
	};
}

/** The API names the web app only through its billing link, which also holds on staging and self-hosted servers. */
function addRunnerPage(billingUrl: string, slug: string): string | undefined {
	if (!URL.canParse(billingUrl)) return undefined;
	return new URL(`/org/${encodeURIComponent(slug)}/settings/integrations?open=runners`, billingUrl).href;
}

/** With `--no-wait` no Warden Mac was asked for, so whether one would start is not known: the hint says how to find out. */
function reportNoRunner(ctx: CommandContext, options: SetupOptions, opts: RouteOpts): Route {
	const hint = [
		`an organization owner or admin adds a Mac at ${options.page ?? "Runners → Add runner in the web app"}`,
		...sshHostHint(ctx),
		...(opts.waitMs === 0
			? ["or claim again without --no-wait, which starts a Warden Mac when your organization can use one"]
			: []),
		...(options.rent !== undefined ? [`or rent a hosted simulator: warden claim ios --remote (${options.rent})`] : []),
	].join("; ");
	reportError(ctx, "claim", `${NEEDS_MAC}, and your organization has no runners you can use`, {
		code: "NO_CAPACITY",
		capacityReason: "no-runner",
		hint,
	});
	note(ctx, hint);
	return { kind: "failed", code: CLAIM_ERRORS.NO_CAPACITY.exit };
}

/** The steps, the page opened, then a wait for the runner to come online. The code never passes through this command. */
async function setUpRunner(ctx: CommandContext, options: SetupOptions, opts: RouteOpts): Promise<Route> {
	const opened = options.page !== undefined && (await openBrowser(ctx, options.page));
	const where = options.page ?? "the web app (Runners → Add runner)";
	ctx.err(`1. ${opened ? "Opened" : "Open"} ${where} and name the runner. This makes a one-time code.`);
	ctx.err("   Only an organization owner or admin can: if that is not you, send them the link.");
	ctx.err(`2. On the Mac (with Xcode), run: ${ctx.ui.color.bold(enrollCommand(ctx))}`);
	ctx.err("3. Paste the code there when it asks.");
	const waiting = "waiting for the runner to come online (Ctrl-C to stop)…";
	const spinner = ctx.ui.spinner(waiting);
	let why = "";
	const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
	const deadline = ctx.now() + SETUP_WAIT_MS;
	while (ctx.now() < deadline) {
		await sleep(POLL_MS);
		const found = await resolveAutoHost(ctx, "ios");
		if (found.success) {
			spinner.succeed(`runner ${found.data.host.name} is online`);
			return usingRunner(ctx, found.data, opts);
		}
		// waiting longer fixes neither
		if (found.error.why === "unusable" || found.error.why === "session") {
			spinner.fail("stopped waiting");
			return failedRoute(ctx, found.error);
		}
		// not enrolled yet, enrolled but not connected, paused, full, or a dropped poll: keep waiting, saying which
		if (found.error.message !== why) {
			why = found.error.message;
			spinner.update(found.error.why === "no-runners" ? waiting : `${waiting} ${why}`);
		}
	}
	spinner.fail("no runner came online");
	const hint = "once the runner is online, run warden claim ios again: it is used on its own";
	reportError(ctx, "claim", `gave up waiting for a runner: ${why}`, {
		code: "NO_CAPACITY",
		capacityReason: "no-runner",
		hint,
	});
	note(ctx, hint);
	return { kind: "failed", code: CLAIM_ERRORS.NO_CAPACITY.exit };
}
