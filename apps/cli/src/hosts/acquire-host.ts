import { parseDuration } from "@delacour/warden-core/duration";
import { listHosts } from "@delacour/warden-core/hosts/registry";
import type { Platform } from "@delacour/warden-core/types";
import { type ErrorResult, err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { note } from "../output";
import type { RelayHost } from "../remote/api.types";
import type { Authed } from "../remote/session";
import { AUTO_HOST, CLOUD_HOST, isPickedHost } from "./cloud";
import {
	type AutoHostError,
	localNameFor,
	pickFailed,
	type ResolvedHost,
	recordRunner,
	reportAutoHostFailure,
	reportHostFailure,
	resolveAutoHost,
	resolveHost,
	signedIn,
} from "./remote";
import { acquireMac, type MacError } from "./warden-mac";

/**
 * The host a claim runs on when it names none: a runner somebody enrolled, else a Warden Mac, which may have to start
 * first. Every command that claims on a host comes through here, so they all pick, wait and fail alike.
 */

/**
 * `notOffered`: no Warden Mac is to be had here (the server has none, or not for this organization now), so whatever a
 * claim did before they existed is still its answer.
 */
export type AcquireError = AutoHostError & { notOffered?: true };

export type AcquireOptions = {
	/** how long a Warden Mac may take to start (`--wait`, 0 for `--no-wait`); undefined = `MAC_WAIT_MS` */
	waitMs?: number | undefined;
};

/** `--wait` / `--no-wait` as the time a Warden Mac may take to start; undefined when neither was given. */
export function startWaitMs(wait: string | false | undefined): Result<number | undefined> {
	if (wait === undefined) return ok(undefined);
	return wait === false ? ok(0) : parseDuration(wait);
}

const failed = (error: AcquireError): ErrorResult<AcquireError> => ({ success: false, error });

function macFailure({ kind, message, billingUrl }: MacError): AcquireError {
	const link = billingUrl !== undefined ? { billingUrl } : {};
	switch (kind) {
		case "no-credit":
			return { message, why: "mac", code: "credits_exhausted", ...link };
		case "machine-required":
			return { message, why: "mac", code: "machine_required_for_trial" };
		case "suspended":
			return { message, why: "mac", ...link };
		case "session":
			return { message, why: "session", code: "HOST_UNKNOWN" };
		case "absent":
		case "not-offered":
			return { message, why: "mac", code: "NO_CAPACITY", notOffered: true };
		default:
			return { message, why: "mac", code: "NO_CAPACITY" };
	}
}

/** Written whole each time: the host outlives its Macs, so an end it had with an earlier one must not stay. */
async function recordMac(ctx: CommandContext, mac: RelayHost, authed: Authed): Promise<Result<ResolvedHost>> {
	const held = listHosts(ctx.store()).find((h) => h.relay?.hostId === mac.id);
	const name = held !== undefined ? ok(held.name) : localNameFor(ctx, mac);
	if (!name.success) return name;
	const recorded = await recordRunner(ctx, name.data, mac, authed);
	return recorded.success ? ok({ host: recorded.data, note: `using Warden Mac ${name.data}` }) : recorded;
}

async function wardenMac(ctx: CommandContext, waitMs?: number): Promise<Result<ResolvedHost, AcquireError>> {
	const authed = await signedIn(ctx);
	if (!authed.success) {
		return failed({
			message: `a Warden Mac is your organization's: ${authed.error}`,
			why: "unlisted",
			code: "HOST_UNKNOWN",
		});
	}
	const mac = await acquireMac(ctx, authed.data, waitMs);
	if (!mac.success) return failed(macFailure(mac.error));
	const recorded = await recordMac(ctx, mac.data, authed.data);
	return recorded.success ? recorded : failed({ message: recorded.error, why: "unusable" });
}

/** The Mac answers that leave it to the organization's own runners: their error stands, with what the server said. */
const leavesItToRunners = (error: MacError["kind"] | undefined): boolean =>
	error === "absent" || error === "not-offered";

/** `--host auto`: an enrolled runner that can take the device, else (iOS) a Warden Mac. */
async function autoHost(
	ctx: CommandContext,
	platform: Platform,
	waitMs?: number
): Promise<Result<ResolvedHost, AcquireError>> {
	const own = await resolveAutoHost(ctx, platform);
	if (own.success || platform !== "ios") return own;
	const { why, message } = own.error;
	if (why !== "no-runners" && why !== "none-free") return own;
	const authed = await signedIn(ctx);
	if (!authed.success) return own;
	const mac = await acquireMac(ctx, authed.data, waitMs);
	if (!mac.success) {
		if (!leavesItToRunners(mac.error.kind)) return failed(macFailure(mac.error));
		const said = mac.error.kind === "absent" ? message : `${message}; ${mac.error.message}`;
		return failed({ ...own.error, message: said, notOffered: true });
	}
	const recorded = await recordMac(ctx, mac.data, authed.data);
	return recorded.success ? recorded : failed({ message: recorded.error, why: "unusable" });
}

/** The host for `--host auto` or `--host cloud`. `cloud` is a Warden Mac whatever else is online. */
export async function acquireHost(
	ctx: CommandContext,
	want: typeof AUTO_HOST | typeof CLOUD_HOST,
	platform: Platform,
	{ waitMs }: AcquireOptions = {}
): Promise<Result<ResolvedHost, AcquireError>> {
	if (want === AUTO_HOST) return autoHost(ctx, platform, waitMs);
	if (platform !== "ios") {
		return failed({ message: `--host ${CLOUD_HOST} is a Warden Mac, which has no Android emulators`, why: "unusable" });
	}
	return wardenMac(ctx, waitMs);
}

/**
 * Another Warden Mac, for a claim whose Mac went away before it arrived. The failure is {@link pickFailed}'s string.
 * `at`: the claim's context, so the start reports under whatever spinner the claim is running.
 */
export type ReplaceHost = (at?: CommandContext) => Promise<Result<string>>;

/** `onNotOffered`: told when there is no other because Warden Macs are not to be had here (`AcquireError`). */
export function replaceMac(
	ctx: CommandContext,
	{ waitMs, onNotOffered }: AcquireOptions & { onNotOffered?: () => void } = {}
): ReplaceHost {
	return async (at = ctx) => {
		const got = await wardenMac(at, waitMs);
		if (got.success) return ok(got.data.host.name);
		if (got.error.notOffered) onNotOffered?.();
		return err(pickFailed(got.error));
	};
}

/** `replace` is there when nobody named the host, so the claim may move to another. */
export type CommandHost = { ok: true; name: string; replace?: ReplaceHost } | { ok: false; code: number };

/** `--host <name|auto|cloud>` for a command: the host's name here (its note printed), or the exit code of why there is none. */
export async function hostForCommand(
	ctx: CommandContext,
	scope: string,
	name: string,
	platform: Platform,
	{ reword = (error) => error, ...opts }: AcquireOptions & { reword?: (error: string) => string } = {}
): Promise<CommandHost> {
	if (isPickedHost(name)) {
		const got = await acquireHost(ctx, name === CLOUD_HOST ? CLOUD_HOST : AUTO_HOST, platform, opts);
		if (!got.success) return { ok: false, code: reportAutoHostFailure(ctx, scope, got.error) };
		if (got.data.note !== undefined) note(ctx, got.data.note);
		return { ok: true, name: got.data.host.name, replace: replaceMac(ctx, opts) };
	}
	const resolved = await resolveHost(ctx, name, platform);
	if (!resolved.success) return { ok: false, code: reportHostFailure(ctx, scope, reword(resolved.error)) };
	if (resolved.data.note !== undefined) note(ctx, resolved.data.note);
	return { ok: true, name: resolved.data.host.name };
}
