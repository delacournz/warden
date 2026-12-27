import { formatDuration } from "@delacour/warden-core/duration";
import { getHost, listHosts } from "@delacour/warden-core/hosts/registry";
import type { Platform } from "@delacour/warden-core/types";
import { ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { note, reportError } from "../output";
import type { ApiError, RelayHost, RelayHostManagedState, RelayHostStartFailure } from "../remote/api.types";
import type { CloudRunnerErrorCode } from "../remote/errors";
import type { Authed } from "../remote/session";
import { CLOUD_HOST, isManaged, osWhy, unknownWhy } from "./cloud";
import { hostForCommand, localNameFor, recordRunner } from "./remote";

/**
 * `claim --host cloud`: ask warden-api for a cloud runner (which starts one when none is running), wait until it is
 * online, record it, and hand its name to the ordinary claim on a host. Nothing local is written before it is online.
 */

/** how long a start is waited for when `--wait` / `--no-wait` don't say */
export const CLOUD_WAIT_MS = 5 * 60_000;
export const CLOUD_POLL_MS = 2000;

const PREFIX = "cloud runner";

export type CloudRunnerError = { message: string; code?: CloudRunnerErrorCode; billingUrl?: string };

const fail = (message: string, more: Omit<CloudRunnerError, "message"> = {}) => ({
	success: false as const,
	error: { message: `${PREFIX}: ${message}`, ...more },
});

const POOL: Record<Platform, string> = { ios: "iOS", android: "Android" };

/** What an admin must do, by warden-api's code. */
const REFUSALS: Record<string, { code: CloudRunnerErrorCode; message: (platform: Platform) => string }> = {
	NAMESPACE_NOT_CONNECTED: {
		code: "NAMESPACE_NOT_CONNECTED",
		message: () =>
			"your organization has not connected a Namespace workspace: an organization admin connects one in the warden web app, under Integrations",
	},
	NAMESPACE_TOKEN_INVALID: {
		code: "NAMESPACE_TOKEN_INVALID",
		message: () =>
			"your organization's Namespace token no longer works: an organization admin reconnects the workspace in the warden web app, under Integrations",
	},
	POOL_DISABLED: {
		code: "POOL_DISABLED",
		message: (platform) =>
			`the ${POOL[platform]} pool is turned off: an organization admin turns it on in the warden web app, under Integrations`,
	},
	POOL_AT_MAX: {
		code: "POOL_AT_MAX",
		message: () => "every cloud runner is busy and no more may start: try again when one frees up",
	},
};

function acquireFailure(error: ApiError, platform: Platform): { success: false; error: CloudRunnerError } {
	if (error.kind === "payment_required") {
		const at = error.billingUrl ? `: upgrade at ${error.billingUrl}` : "";
		return fail(`your organization's plan has none; they need a paid plan${at}`, {
			code: "PLAN_REQUIRED",
			...(error.billingUrl ? { billingUrl: error.billingUrl } : {}),
		});
	}
	if (error.kind === "http" && error.code !== undefined) {
		const refusal = REFUSALS[error.code];
		if (refusal) return fail(refusal.message(platform), { code: refusal.code });
	}
	if (error.kind === "not_found" || (error.kind === "http" && error.status === 501)) {
		return fail("this warden server does not offer cloud runners yet");
	}
	if (error.kind === "unauthorized") return fail(`${error.message} (session expired? run warden login)`);
	return fail(error.message);
}

/** The states an instance passes through on its way up. */
const STARTING: readonly RelayHostManagedState[] = ["requested", "creating", "booting", "online"];

type Look = { kind: "ready"; host: RelayHost } | { kind: "starting"; state: string } | { kind: "refused"; why: string };

const SEE_RUNNERS_PAGE = "see the runners page in the warden web app";

/** Why a start was given up, in the server's words when it sent any. They are data to print, never to act on. */
function failedWhy(failure: RelayHostStartFailure | undefined): string {
	if (failure?.message !== undefined) return failure.message;
	return failure?.reason === "boot_timeout" ? "the machine started but its runner never connected" : SEE_RUNNERS_PAGE;
}

/**
 * A start that was given up sits in `stopping` until its machine is destroyed and only then reads `failed`, so the
 * failure is looked at before the state: "run the claim again" would be the wrong advice for it.
 */
function look(host: RelayHost, platform: Platform): Look {
	const refused = (why: string): Look => ({ kind: "refused", why });
	const unknown = unknownWhy(host);
	if (unknown !== undefined) return refused(`${host.name} ${unknown}`);
	const state = host.managed?.state;
	if (!isManaged(host) || state === undefined) return refused(`${host.name} did not report its cloud instance`);
	const failure = host.managed?.failure;
	if (failure !== undefined || state === "failed")
		return refused(`${host.name} failed to start: ${failedWhy(failure)}`);
	if (!STARTING.includes(state)) return refused(`${host.name} is ${state}: run the claim again`);
	if (host.status === "paused") return refused(`${host.name} is paused by an organization admin`);
	if (state !== "online") return { kind: "starting", state };
	if (host.status !== "online") return { kind: "starting", state: "connecting" };
	const os = osWhy(host, platform);
	return os === undefined ? { kind: "ready", host } : refused(`${host.name} ${os}`);
}

/** Worth another poll: the API or the network, not an answer about this runner. */
const transient = (error: ApiError): boolean =>
	error.kind === "network" || error.kind === "invalid_response" || (error.kind === "http" && error.status >= 500);

type Poll = Look | { kind: "retry"; why: string };

async function poll(authed: Authed, hostId: string, platform: Platform): Promise<Poll> {
	const got = await authed.api.getHost(hostId);
	if (got.success) return look(got.data, platform);
	return transient(got.error) ? { kind: "retry", why: got.error.message } : { kind: "refused", why: got.error.message };
}

function timedOut(last: string, waitMs: number) {
	const why =
		waitMs === 0
			? `still starting (${last}) and --no-wait was given: claim again in a few minutes`
			: `not online after ${formatDuration(waitMs)} (${last}): it may still be starting, so claim again or pass a longer --wait`;
	return fail(why, { code: "CLOUD_RUNNER_TIMEOUT" });
}

/** Poll the runner until it can take a claim, printing each state once, for at most `waitMs`. */
async function waitOnline(
	ctx: CommandContext,
	authed: Authed,
	hostId: string,
	platform: Platform,
	waitMs: number
): Promise<Result<RelayHost, CloudRunnerError>> {
	const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
	const deadline = ctx.now() + waitMs;
	let shown: string | undefined;
	let last = "no answer";
	for (;;) {
		const seen = await poll(authed, hostId, platform);
		if (seen.kind === "ready") return ok(seen.host);
		if (seen.kind === "refused") return fail(seen.why);
		last = seen.kind === "starting" ? seen.state : seen.why;
		const left = deadline - ctx.now();
		if (left <= 0) return timedOut(last, waitMs);
		if (seen.kind === "starting" && last !== shown) {
			note(ctx, `${PREFIX}: starting (${last})…`);
			shown = last;
		}
		await sleep(Math.min(CLOUD_POLL_MS, left));
	}
}

/** An online cloud runner for `platform`, recorded here: its local name. */
export async function cloudRunner(
	ctx: CommandContext,
	platform: Platform,
	waitMs: number
): Promise<Result<string, CloudRunnerError>> {
	const { authedApi } = await import("../remote/session");
	const authed = authedApi(ctx);
	if (!authed.success) return fail(authed.error);
	const acquired = await authed.data.api.acquireRunner(platform);
	if (!acquired.success) return acquireFailure(acquired.error, platform);
	const { kind, host, instance } = acquired.data;
	if (instance.state === "unknown") {
		return fail(`${host.name} reports something this version does not know: update warden (warden update)`);
	}
	const online = await waitOnline(ctx, authed.data, host.id, platform, waitMs);
	if (!online.success) return online;
	const held = listHosts(ctx.store()).find((h) => h.relay?.hostId === online.data.id);
	const name = held?.name ?? localNameFor(ctx, online.data);
	if (name === undefined) return fail(`${online.data.name}: every local name for this runner is taken; warden host ls`);
	const recorded = await recordRunner(ctx, name, online.data, authed.data);
	if (!recorded.success) return fail(recorded.error);
	if (kind === "pool_full") note(ctx, `${PREFIX}: every cloud runner is busy; queueing on ${name}`);
	return ok(name);
}

/**
 * The host `claim --host <arg>` claims on. `cloud` starts or finds a cloud runner, unless you already have a host of
 * your own by that name; anything else is `hostForCommand`'s.
 */
export async function claimHost(
	ctx: CommandContext,
	hostArg: string,
	platform: Platform,
	waitMs: number | undefined
): Promise<{ ok: true; name: string } | { ok: false; code: number }> {
	if (hostArg !== CLOUD_HOST) return hostForCommand(ctx, "claim", hostArg, platform);
	if (getHost(ctx.store(), CLOUD_HOST) !== undefined) {
		note(ctx, `using your host named ${CLOUD_HOST}; to start cloud runners instead: warden host rm ${CLOUD_HOST}`);
		return hostForCommand(ctx, "claim", hostArg, platform);
	}
	const runner = await cloudRunner(ctx, platform, waitMs ?? CLOUD_WAIT_MS);
	if (runner.success) return { ok: true, name: runner.data };
	const { message, code, billingUrl } = runner.error;
	reportError(ctx, "claim", message, code ? { code, ...(billingUrl ? { billingUrl } : {}) } : undefined);
	return { ok: false, code: 1 };
}
