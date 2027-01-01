import { claimError } from "@delacour/warden-core/claim-errors";
import { formatDuration } from "@delacour/warden-core/duration";
import { ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { note } from "../output";
import {
	type ApiError,
	isUnavailable,
	type MacAcquired,
	type MacInstance,
	type ManagedMac,
	type RelayHost,
} from "../remote/api.types";
import { cloudFailure } from "../remote/errors";
import { machineDepsFor, machineHash } from "../remote/machine";
import type { Authed } from "../remote/session";
import { withSpinner } from "../spinner-context";
import { pickOnlineMac } from "./cloud";

/**
 * Warden Macs: hosted Macs an organization's members share, which warden's API starts when a claim needs one and stops
 * once nobody uses them. A claim asks the API for one (`POST /v1/runners/acquire`), even when a running one is listed:
 * the API keeps the Mac it answers running until the claim is there, and starts another when all are full. The one
 * exception is `--no-wait`, which must start none (`onlineMac`).
 */

/** How long a start is waited for when `--wait` / `--no-wait` don't say. The API gives up a start that fails, and says why. */
export const MAC_WAIT_MS = 10 * 60_000;
/** The API allows a person 120 host reads a minute, whatever number of claims wait. */
export const MAC_POLL_MS = 5000;

/**
 * What the relay answers a claim on a Mac that is going away. The text is the relay's contract, matched as it is: a
 * claim that may run on any Mac then asks for another one.
 */
export const MAC_DRAINING = "This Warden Mac is stopping and takes no new claims: claim again to get another one";

/**
 * Why there is no Mac to claim on. `absent`: this server has no Warden Macs at all. `not-offered`: it has, but not for
 * this organization now. `no-credit` / `suspended`: billing. `machine-required`: a free trial that this machine cannot
 * unlock. `session`: the login. `none`: none could be had this time.
 */
export type MacErrorKind =
	| "absent"
	| "not-offered"
	| "no-credit"
	| "suspended"
	| "machine-required"
	| "session"
	| "none";
export type MacError = { kind: MacErrorKind; message: string; billingUrl?: string };

const refuse = (kind: MacErrorKind, message: string, billingUrl?: string) => ({
	success: false as const,
	error: { kind, message, ...(billingUrl !== undefined ? { billingUrl } : {}) },
});

/** The codes that say Warden Macs are not to be had here, so other runners are the only way. */
const NOT_OFFERED: readonly string[] = [
	"REMOTE_NOT_READY",
	"POOL_DISABLED",
	"RELAY_NOT_CONFIGURED",
	"MACS_UNAVAILABLE",
];

function acquireRefusal(error: ApiError): { success: false; error: MacError } {
	const link = "billingUrl" in error && error.billingUrl !== undefined ? error.billingUrl : undefined;
	const at = link === undefined ? "" : `: ${link}`;
	switch (error.kind) {
		case "payment_required":
			return refuse("no-credit", `The organization has no credit${at}`, link);
		case "forbidden":
			if (error.code === "BILLING_SUSPENDED") return refuse("suspended", `${error.message}${at}`, link);
			return error.code === "MACHINE_REQUIRED_FOR_TRIAL"
				? refuse("machine-required", cloudFailure(error).message)
				: refuse("none", error.message);
		case "not_found":
			return refuse("absent", "this warden server has no Warden Macs");
		case "unauthorized":
			return refuse("session", `${error.message} (session expired? run warden login)`);
		case "http":
			return refuse(
				error.code !== undefined && NOT_OFFERED.includes(error.code) ? "not-offered" : "none",
				error.message
			);
		default:
			return refuse("none", error.message);
	}
}

/** `$0.10`, or as many more digits as the price has. */
function dollars(usd: number): string {
	const cents = usd.toFixed(2);
	return `$${Number(cents) === usd ? cents : String(Number(usd.toFixed(4)))}`;
}

/** The store key holding the last Mac start this machine was told about. */
const NOTICE_META = "warden-mac-notice";

/**
 * A claim can start a Mac that costs money with no flag saying so, so each start is announced once here. The API does not
 * say who started it, so the words also fit a member who joins a colleague's start.
 */
async function announce(ctx: CommandContext, authed: Authed, instance: MacInstance): Promise<void> {
	const store = ctx.store();
	if (store.getMeta(NOTICE_META) === instance.id) return;
	store.setMeta(NOTICE_META, instance.id);
	const billing = await authed.api.getBilling();
	const rate = billing.success ? billing.data.macRatePerMinuteUsd : undefined;
	const price = rate === undefined ? "" : ` (${dollars(rate)}/min)`;
	const storageRate = billing.success ? billing.data.macStorageRatePerGbMonthUsd : undefined;
	const storage = storageRate ? `; its saved disk is billed at ${dollars(storageRate)} per GB a month` : "";
	note(
		ctx,
		`a Warden Mac is starting for your organization: it is billed per minute while it runs${price} and stops when idle${storage}`
	);
}

type Look =
	| { kind: "ready"; host: RelayHost }
	| { kind: "starting"; state: string }
	/** it went away again before this claim got there */
	| { kind: "gone"; why: string }
	| { kind: "failed"; why: string };

function startFailure(host: RelayHost, mac: ManagedMac): Look {
	const fallback = mac.failure?.reason === "boot_timeout" ? "it did not come up in time" : "see Runners in the web app";
	return { kind: "failed", why: `${host.name} did not start: ${mac.failure?.message ?? fallback}` };
}

/** Where the Mac asked for stands, short of online. */
function lookNotOnline(host: RelayHost, mac: ManagedMac): Look {
	switch (mac.state) {
		case "requested":
		case "creating":
		case "booting":
			return { kind: "starting", state: mac.state };
		case "unknown":
			return {
				kind: "failed",
				why: `${host.name} reports something this version does not know: update warden (warden update)`,
			};
		default:
			return { kind: "gone", why: `${host.name} is ${mac.state}` };
	}
}

/** Where the start stands. The host outlives its Macs, so an end or a failure counts only for the Mac asked for. */
function look(host: RelayHost, instanceId: string): Look {
	if (host.status === "paused") return { kind: "failed", why: `${host.name} is paused by an organization admin` };
	const mac = host.managed;
	if (mac === undefined) return { kind: "failed", why: `${host.name} did not report its Mac` };
	if (mac.state === "online") {
		return host.status === "online" ? { kind: "ready", host } : { kind: "starting", state: "connecting" };
	}
	if (mac.instanceId !== instanceId) return { kind: "starting", state: "waiting for its Mac" };
	return mac.failure !== undefined || mac.state === "failed" ? startFailure(host, mac) : lookNotOnline(host, mac);
}

async function lookAgain(authed: Authed, host: RelayHost, instanceId: string): Promise<Result<Look, MacError>> {
	const got = await authed.api.getHost(host.id);
	if (got.success) return ok(look(got.data, instanceId));
	// worth another look: not an answer about this Mac
	if (isUnavailable(got.error)) return ok({ kind: "starting", state: got.error.message });
	if (got.error.kind === "unauthorized") return acquireRefusal(got.error);
	return refuse("none", `${host.name}: ${got.error.message}`);
}

type Waited = { kind: "ready"; host: RelayHost } | { kind: "gone"; why: string };

/** Look at the Mac until it takes claims, saying each state once, for at most `waitMs`. */
async function waitOnline(
	ctx: CommandContext,
	authed: Authed,
	{ host, instance }: MacAcquired,
	waitMs: number
): Promise<Result<Waited, MacError>> {
	const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
	const deadline = ctx.now() + waitMs;
	let shown = "";
	let seen = look(host, instance.id);
	for (;;) {
		if (seen.kind === "ready" || seen.kind === "gone") return ok(seen);
		if (seen.kind === "failed") return refuse("none", seen.why);
		const left = deadline - ctx.now();
		if (left <= 0) {
			return refuse(
				"none",
				`${host.name} is still starting (${seen.state}) after ${formatDuration(waitMs)}: claim again to wait for the same Mac`
			);
		}
		if (seen.state !== shown) {
			shown = seen.state;
			note(ctx, `${host.name}: ${shown}…`);
		}
		await sleep(Math.min(MAC_POLL_MS, left));
		const again = await lookAgain(authed, host, instance.id);
		if (!again.success) return again;
		seen = again.data;
	}
}

async function acquireOnce(ctx: CommandContext, authed: Authed, waitMs: number): Promise<Result<Waited, MacError>> {
	// the hashed machine id unlocks a held free trial, as it does for a hosted device; CI has none
	const machine = await machineHash(machineDepsFor(ctx));
	const acquired = await authed.api.acquireMac(machine.kind === "found" ? { machine: machine.hash } : {});
	if (!acquired.success) return acquireRefusal(acquired.error);
	const { full, host, instance } = acquired.data;
	if (full) note(ctx, `every Warden Mac is busy: the claim queues on ${host.name}`);
	const seen = look(host, instance.id);
	if (seen.kind !== "starting") return waitOnline(ctx, authed, acquired.data, waitMs);
	await announce(ctx, authed, instance);
	const eta = instance.readyEtaS
		? ` (about ${formatDuration(instance.readyEtaS * 1000)} until its first simulator)`
		: "";
	return withSpinner(ctx, `starting ${host.name}${eta}…`, async (sctx, spinner) => {
		const waited = await waitOnline(sctx, authed, acquired.data, waitMs);
		if (waited.success && waited.data.kind === "ready") spinner.succeed(`${host.name} is online`);
		else spinner.fail(`${host.name} is not online`);
		return waited;
	});
}

const STARTING: readonly string[] = ["requested", "creating", "booting"];

/**
 * `--no-wait`: a Warden Mac that takes claims now, off the list. Asking the API for one could start, and bill, a Mac.
 * With none listed at all, whether they are offered here is not known, so it counts as not offered.
 */
async function onlineMac(authed: Authed): Promise<Result<RelayHost, MacError>> {
	const listed = await authed.api.listHosts();
	if (!listed.success) {
		return listed.error.kind === "unauthorized"
			? acquireRefusal(listed.error)
			: refuse("none", `your organization's runners: ${listed.error.message}`);
	}
	const online = pickOnlineMac(listed.data);
	if (online !== undefined) return ok(online);
	const macs = listed.data.filter((h) => h.provider === "managed");
	const starting = macs.find((h) => STARTING.includes(h.managed?.state ?? ""));
	if (starting !== undefined) {
		return refuse(
			"none",
			`${starting.name} is still starting (${starting.managed?.state}) and --no-wait was given: claim again without it to wait for the same Mac`
		);
	}
	return refuse(
		macs.length === 0 ? "not-offered" : "none",
		"no Warden Mac is online, and --no-wait starts none: claim again without it to start one"
	);
}

/** A Warden Mac that takes claims now, started and waited for when needed. One that goes away meanwhile is replaced once. */
export async function acquireMac(
	ctx: CommandContext,
	authed: Authed,
	waitMs: number = MAC_WAIT_MS
): Promise<Result<RelayHost, MacError>> {
	if (waitMs === 0) return onlineMac(authed);
	let got = await acquireOnce(ctx, authed, waitMs);
	if (got.success && got.data.kind === "gone") {
		note(ctx, `${got.data.why}: getting another Warden Mac`);
		got = await acquireOnce(ctx, authed, waitMs);
	}
	if (!got.success) return got;
	return got.data.kind === "ready" ? ok(got.data.host) : refuse("none", got.data.why);
}

const ANOTHER = "warden claim ios --host auto gets another";
export const MAC_GOING = `this Warden Mac is stopping and takes no new claims: ${ANOTHER}`;

/** Why the Mac a member named takes no claim now, or undefined when it does. */
export function namedMacWhy(host: RelayHost): string | undefined {
	switch (host.managed?.state) {
		case "online":
			return undefined;
		case "draining":
		case "stopping":
			return MAC_GOING;
		case "requested":
		case "creating":
		case "booting":
			return "this Warden Mac is still starting: warden claim ios --host auto waits for it";
		case "stopped":
		case "failed":
			return `this Warden Mac is not running: ${ANOTHER}`;
		default:
			return "this Warden Mac reports something this version does not know: update warden (warden update)";
	}
}

/**
 * `error` for a claim whose idempotency key already holds `leaseIds` on that Mac. Claiming again with the key comes back
 * here until they are released, so that is the way to another Mac.
 */
export const releaseFirst = (error: string, leaseIds: readonly string[]): string =>
	error.replace(
		ANOTHER,
		`your idempotency key holds a lease on it: run warden release ${leaseIds.join(" ")}, then claim again to get another`
	);

/** A claim error for a Mac that cannot take the claim (exit 7, `no-runner`). */
export const macRefusal = (name: string, why: string): string =>
	claimError({ code: "NO_CAPACITY", capacityReason: "no-runner" }, `${name}: ${why}`);

/** The relay turned the claim away because the Mac is going away. */
export const isDrainingRefusal = (error: string): boolean => error.endsWith(`: the relay: ${MAC_DRAINING}`);
