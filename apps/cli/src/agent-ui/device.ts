import { parseClaimError } from "@delacour/warden-core/claim-errors";
import { type PidAlive, processAlive } from "@delacour/warden-core/liveness";
import { isEmulatorSerial } from "@delacour/warden-core/providers/android";
import { DEVICE_LOCKED_HINT } from "@delacour/warden-core/providers/unlock-wait";
import { PRIORITY } from "@delacour/warden-core/queue";
import { wardenHome } from "@delacour/warden-core/store";
import {
	describeOwner,
	isPhysicalIosId,
	type Lease,
	type Owner,
	type Platform,
	sameOwner,
} from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { claimWithFlags, leasePidFor, parseClaimFlags, parsePlatform, resolveOwner } from "../claim-flags";
import type { CommandContext } from "../context";
import { type CallerLease, type DeviceLeaseError, ensureCallerLease } from "../device-lease";
import { deviceTarget } from "../hooks/claude-pretool";
import { awaitPhonesUnlocked, isLockedClaimError, lockedClaimMessage } from "../physical-lock";
import { AMBIGUOUS_HINT, ambiguousMessage, pickPhysical } from "../physical-pick";
import { type UiDeviceInfo, type UiError, uiError } from "./output";
import { checkPhone, type PhoneCheck, phoneStateError } from "./phone";

/** Label on leases `warden ui --claim` creates. */
export const UI_LEASE_LABEL = "warden ui";

/** Device-selection flags shared by every `warden ui` subcommand. */
export type UiDeviceFlags = {
	udid?: string;
	serial?: string;
	lease?: string;
	/** take over a stale/missing lease, or claim a device when none is named or held */
	claim?: boolean;
	/** platform for a claim with no device named (default ios) */
	platform?: string;
	profile?: string;
	runtime?: string;
	/** drive the device even while a live warden process holds the caller's lease on it, or the user holds it from another shell */
	force?: boolean;
	/** with `--claim` and no device named: claim a connected phone (`warden claim --physical`) */
	physical?: boolean;
};

/** How `resolveUiDevice` checks the lease: `exclusive` = refuse an own lease a live warden process holds. */
export type UiLeaseCheck = { exclusive: boolean; pidAlive?: PidAlive; borrow?: boolean };

/** Where the device came from. */
export type UiDeviceSource = "flag" | "WARDEN_UDID" | "WARDEN_UDIDS" | "lease" | "claim";

export type UiDevice = UiDeviceInfo & {
	lease: Lease;
	/** `claimed` = `--claim` with no device named: a fresh `warden claim` */
	action: CallerLease["action"] | "claimed";
	source: UiDeviceSource;
};

type Candidate = { id: string; platform?: Platform; source: UiDeviceSource };

/** Platform of an id warden knows (a lease, a device record), else its shape (simulator UUID or physical `XXXXXXXX-XXXXXXXXXXXXXXXX` UDID = ios, else adb serial). */
function platformOf(ctx: CommandContext, id: string): Result<Platform> {
	const store = ctx.store();
	const leased = store.listLeases().find((l) => l.resource.kind === "device" && l.resource.id === id);
	if (leased?.resource.kind === "device") return ok(leased.resource.platform);
	const known = store.listDevices().find((d) => d.id === id);
	if (known) return ok(known.platform);
	const target = deviceTarget(id);
	return target.kind === "device" ? ok(target.platform) : err(`${id} is not a simulator, emulator or physical device`);
}

function fromFlags(ctx: CommandContext, flags: UiDeviceFlags): Result<Candidate | undefined, UiError> {
	if (flags.lease !== undefined) {
		const lease = ctx.store().getLease(flags.lease);
		if (!lease) return fail(uiError("lease_not_found", `no lease ${flags.lease}`, { hint: "see warden ls" }));
		if (lease.resource.kind === "host-device") {
			return ok({ id: lease.resource.id, platform: lease.resource.platform, source: "flag" });
		}
		if (lease.resource.kind !== "device") {
			return fail(uiError("usage", `lease ${flags.lease} is not a device lease`));
		}
		return ok({ id: lease.resource.id, platform: lease.resource.platform, source: "flag" });
	}
	if (flags.serial !== undefined) return ok({ id: flags.serial, platform: "android", source: "flag" });
	if (flags.udid !== undefined) return ok({ id: flags.udid, source: "flag" });
	return ok(undefined);
}

function fromEnv(env: CommandContext["env"]): Candidate | undefined {
	const single = env.WARDEN_UDID?.trim();
	if (single) return { id: single, source: "WARDEN_UDID" };
	const many = (env.WARDEN_UDIDS ?? "").split(/[\s,]+/).filter((s) => s.length > 0);
	const only = many.length === 1 ? many[0] : undefined;
	return only === undefined ? undefined : { id: only, source: "WARDEN_UDIDS" };
}

function fail(error: UiError): { success: false; error: UiError } {
	return { success: false, error };
}

function claimHint(platform: string): string {
	return `run warden claim ${platform} --json, or add --claim`;
}

/** The device leases the caller holds: expired ones too (they are the caller's), not those a reboot ended. */
function callerDeviceLeases(ctx: CommandContext, owner: Owner, platform: Platform | undefined): Lease[] {
	return ctx
		.store()
		.listLeasesByOwner(owner)
		.filter(
			(l) =>
				!l.endedByReboot &&
				(l.resource.kind === "device" || l.resource.kind === "host-device") &&
				(platform === undefined || l.resource.platform === platform)
		);
}

/** How `open` / `close --release` name the shared `warden dev` lease a call attached to. */
/** A phone (its lease says so, or an iPhone UDID): condition and biometric verbs never reach it. */
export function physicalDevice(device: UiDevice): boolean {
	const resource = device.lease.resource;
	return (resource.kind === "device" && resource.physical !== undefined) || isPhysicalIosId(device.udid);
}

export function sharedNote(device: Pick<UiDevice, "lease" | "action">): string {
	const { lease } = device;
	if (device.action === "borrowed") return `borrowing ${lease.id} from ${describeOwner(lease.owner)} (--force)`;
	return `sharing ${lease.id} with warden dev${lease.pid === undefined ? "" : ` (pid ${lease.pid})`}`;
}

/** Used beside a holder that keeps the lease (`warden dev`'s shared lease, or one borrowed with `--force`). */
export function beside(device: Pick<UiDevice, "action">): boolean {
	return device.action === "attached" || device.action === "borrowed";
}

/** A shared (`warden dev`) lease whose holding process is alive: `warden ui` attaches to it. */
function liveShared(lease: Lease, pidAlive: PidAlive): boolean {
	return lease.shared === true && lease.pid !== undefined && pidAlive(lease.pid);
}

/**
 * A failed claim as a `warden ui` error: a phone that stayed locked is `device_locked` (exit 2), a coded claim error
 * keeps its code (`NO_DEVICE` … `LEASE_LOST`, exit 5-11), anything else `failed`.
 */
export function claimError(error: string): UiError {
	const coded = parseClaimError(error);
	if (coded) {
		const details = coded.code === "NO_CAPACITY" ? { details: { capacityReason: coded.capacityReason } } : {};
		return uiError(coded.code, coded.message, { hint: coded.hint, ...details });
	}
	return isLockedClaimError(error)
		? uiError("device_locked", lockedClaimMessage(error), { hint: DEVICE_LOCKED_HINT })
		: uiError("failed", `claim failed: ${error}`);
}

/** An iOS simulator claim on a machine that has none goes where `warden claim ios` sends it. */
function claimsOnRunner(ctx: CommandContext, platform: Platform, owner: Owner, physical: boolean): boolean {
	return platform === "ios" && !physical && owner.kind !== "host" && (ctx.os ?? process.platform) !== "darwin";
}

/** `--claim` with no device at all: `warden claim <platform>` (profile / runtime from the flags). */
async function claimFresh(ctx: CommandContext, owner: Owner, flags: UiDeviceFlags): Promise<Result<UiDevice, UiError>> {
	const platform = parsePlatform(flags.platform ?? "ios");
	if (!platform.success) return fail(uiError("usage", platform.error));
	const parsed = parseClaimFlags(
		platform.data,
		{
			...(flags.profile !== undefined ? { profile: flags.profile } : {}),
			...(flags.runtime !== undefined ? { runtime: flags.runtime } : {}),
			...(flags.physical === true ? { physical: true } : {}),
			label: UI_LEASE_LABEL,
		},
		undefined,
		undefined,
		PRIORITY.high
	);
	if (!parsed.success) return fail(uiError("usage", parsed.error));
	if (claimsOnRunner(ctx, platform.data, owner, flags.physical === true)) {
		return (await import("./claim-runner")).claimOnRunner(ctx, owner, flags, parsed.data.ttlMs);
	}
	// `warden ui` is for agents: never a prompt, several usable phones are the caller's to choose between
	const picked = await pickPhysical(ctx, owner, [parsed.data], { prompt: false });
	if (picked.kind === "ambiguous") {
		return fail(
			uiError("ambiguous_device", ambiguousMessage(picked.platform, picked.candidates), {
				hint: AMBIGUOUS_HINT,
				details: { candidates: picked.candidates },
			})
		);
	}
	if (picked.kind !== "ok")
		return fail(uiError("failed", `claim failed: ${picked.kind === "failed" ? picked.message : "cancelled"}`));
	const outcome = await claimWithFlags(ctx, owner, picked.flags[0] ?? parsed.data, leasePidFor(owner));
	if (!outcome.success) return fail(claimError(outcome.error));
	const claimed = outcome.data.claimed[0];
	if (!claimed) return fail(uiError("failed", "claim returned no device"));
	return ok({
		udid: claimed.device.id,
		platform: claimed.device.platform,
		name: claimed.device.name,
		lease: claimed.lease,
		action: "claimed",
		source: "claim",
	});
}

/**
 * No device named: the caller's single held device (of several, the one live `warden dev` device), `"claim"` (with
 * `--claim`), else an exit-2 error.
 */
function pickHeld(
	ctx: CommandContext,
	owner: Owner,
	flags: UiDeviceFlags,
	platform: Platform | undefined,
	pidAlive: PidAlive
): Result<Candidate | "claim", UiError> {
	const held = callerDeviceLeases(ctx, owner, platform);
	const dev = held.filter((l) => liveShared(l, pidAlive));
	const mine = held.length > 1 && dev.length === 1 ? dev : held;
	if (mine.length > 1) {
		const listing = mine.map((l) =>
			l.resource.kind === "device" || l.resource.kind === "host-device" ? `${l.resource.id} (${l.resource.name})` : l.id
		);
		return fail(
			uiError("ambiguous_device", `several devices leased: ${listing.join(", ")}`, {
				hint: "pick one with --udid <id> (or --serial / --lease)",
				details: { leases: mine.map((l) => l.id) },
			})
		);
	}
	const first = mine[0]?.resource;
	if (first?.kind === "device" || first?.kind === "host-device") {
		return ok({ id: first.id, platform: first.platform, source: "lease" });
	}
	if (flags.claim === true) return ok("claim");
	return fail(
		uiError("no_device_leased", "no device leased", { hint: claimHint(platform ?? flags.platform ?? "ios") })
	);
}

/** The live lease on a warden host's device with this udid, if any. */
function hostLeaseOn(ctx: CommandContext, id: string): Lease | undefined {
	return ctx
		.store()
		.listLeases()
		.find((l) => l.resource.kind === "host-device" && l.resource.id === id);
}

/**
 * A hosted device's id looks like a simulator udid, but no device here has it: refused before a local lease could be
 * made for it, `--claim` or not.
 */
function hostedRefusal(ctx: CommandContext, owner: Owner, id: string): UiError | undefined {
	const lease = ctx
		.store()
		.listLeases()
		.find((l) => l.resource.kind === "remote-device" && l.resource.id === id);
	if (lease === undefined) return undefined;
	const what = `${id} is not a device on this Mac`;
	if (!sameOwner(lease.owner, owner)) {
		return uiError("device_foreign", `${what}: a hosted device leased by ${describeOwner(lease.owner)}`);
	}
	return uiError("usage", `${what}: it is the hosted device of lease ${lease.id}, which warden ui can't drive yet`, {
		hint: `warden view ${lease.id} shows it`,
	});
}

/** A host's device: only its own lease's owner drives it (heartbeat here; the keepalive renews the host's). */
function leaseHostDevice(
	ctx: CommandContext,
	owner: Owner,
	lease: Lease,
	source: UiDeviceSource
): Result<UiDevice, UiError> {
	if (lease.resource.kind !== "host-device") return fail(uiError("usage", `lease ${lease.id} is not a host device`));
	if (!sameOwner(lease.owner, owner)) {
		return fail(
			uiError(
				"device_foreign",
				`${lease.resource.id} on ${lease.resource.host} is leased by ${describeOwner(lease.owner)}`
			)
		);
	}
	ctx.store().heartbeat([lease.id], ctx.now());
	return ok({
		udid: lease.resource.id,
		platform: lease.resource.platform,
		name: lease.resource.name,
		lease,
		action: "own",
		source,
	});
}

/** `--claim` of a physical iPhone takes a lease: wait for it to be unlocked first (stderr; no lease is held meanwhile). */
async function unlockPhysicalIosForClaim(
	ctx: CommandContext,
	owner: Owner,
	candidate: Candidate,
	platform: Platform,
	claim: boolean
): Promise<Result<undefined, UiError>> {
	if (!(claim && platform === "ios" && isPhysicalIosId(candidate.id))) return ok(undefined);
	const unlocked = await awaitPhonesUnlocked(
		ctx,
		owner,
		{ platform: "ios", profile: "iphone-17", count: 1, max: 1, physical: { ids: [candidate.id] } },
		{ noWait: false }
	);
	return unlocked.success ? ok(undefined) : fail(claimError(unlocked.error));
}

/** A user's shell holds the device: a person is told `--force` borrows it; an agent only when the user asked. */
export function borrowHint(leaseId: string | undefined, platform: Platform, caller: Owner): string {
	const release = leaseId === undefined ? "warden release <leaseId>" : `warden release ${leaseId}`;
	return caller.kind === "user"
		? `you hold it from another shell: re-run with --force to drive it beside that holder, or ${release} first`
		: `a user's shell holds it: add --force only if the user asked you to drive their device, else run warden claim ${platform} --json`;
}

/**
 * The `UiError` for a refused `ensureCallerLease`; only the non-busy/foreign codes hint at `--claim`. A foreign lease
 * the user holds from another shell hints at `--force` (borrow it) or releasing it.
 */
function leaseError(error: DeviceLeaseError, platform: Platform, caller: Owner): UiError {
	const { code, message } = error;
	if (code === "device_foreign" && error.borrowable)
		return uiError(code, message, { hint: borrowHint(error.leaseId, platform, caller) });
	return code === "device_foreign" || code === "device_busy"
		? uiError(code, message)
		: uiError(code, message, { hint: `add --claim, or run warden claim ${platform} --json` });
}

/** After a fresh claim, undoes conditions an earlier holder left on the device (each failure goes to stderr). */
async function undoLeftoverConditions(ctx: CommandContext, platform: Platform, id: string): Promise<void> {
	const { undoOrphansWith } = await import("@delacour/warden-core/conditions/orphans");
	const report = await undoOrphansWith(ctx.store(), { exec: ctx.exec, env: ctx.env, now: ctx.now }, { platform, id });
	for (const e of report.errors) ctx.err(`warden: leftover condition on ${id} not undone — ${e}`);
}

/** The `ensureCallerLease` options a `UiLeaseCheck` sets. */
function checkOptions(check: UiLeaseCheck): { exclusive: boolean; borrow?: true } {
	return check.borrow === true ? { exclusive: check.exclusive, borrow: true } : { exclusive: check.exclusive };
}

/** Prove the caller may use `candidate` (heartbeat / refuse / take over with `--claim`). */
async function leaseCandidate(
	ctx: CommandContext,
	owner: Owner,
	candidate: Candidate,
	claim: boolean,
	check: UiLeaseCheck
): Promise<Result<UiDevice, UiError>> {
	const platform = candidate.platform !== undefined ? ok(candidate.platform) : platformOf(ctx, candidate.id);
	if (!platform.success) return fail(uiError("usage", platform.error));
	const phone: PhoneCheck =
		platform.data === "android" && !isEmulatorSerial(candidate.id)
			? await checkPhone(ctx, candidate.id)
			: { kind: "other" };
	const unlocked = await unlockPhysicalIosForClaim(ctx, owner, candidate, platform.data, claim);
	if (!unlocked.success) return unlocked;
	const pid = leasePidFor(owner);
	const leased = ensureCallerLease(ctx.store(), owner, platform.data, candidate.id, {
		now: ctx.now(),
		pidAlive: check.pidAlive ?? processAlive,
		claim,
		label: UI_LEASE_LABEL,
		home: wardenHome(ctx.env),
		onNote: (note) => ctx.err(`warden: ${note}`),
		...(pid !== undefined ? { pid } : {}),
		...checkOptions(check),
		...(phone.kind === "phone" ? { physical: phone.physical } : {}),
	});
	if (!leased.success) return fail(leaseError(leased.error, platform.data, owner));
	const { lease, action } = leased.data;
	// the lease is kept: the user fixes the phone (accept the prompt, replug) and retries
	const notReady = phone.kind === "phone" ? phoneStateError(candidate.id, phone.adbState) : undefined;
	if (notReady) return fail(notReady);
	if (claim && (action === "reclaimed" || action === "leased"))
		await undoLeftoverConditions(ctx, platform.data, candidate.id);
	return ok({
		udid: candidate.id,
		platform: platform.data,
		...(lease.resource.kind === "device" ? { name: lease.resource.name } : {}),
		lease,
		action,
		source: candidate.source,
	});
}

/**
 * The device a `warden ui` call acts on, and proof the caller may use it. Order: `--udid|--serial|--lease`
 * → `WARDEN_UDID` → `WARDEN_UDIDS` (if one) → the caller's own device leases (one → it; none → exit 2, or a
 * fresh claim with `--claim`; several → the one live `warden dev` device, else exit 2 listing them). A named device
 * then goes through `ensureCallerLease`: own → heartbeat (a shared `warden dev` lease its live holder keeps →
 * `attached`; held by another live warden process, with `check.exclusive` → exit 2 `device_busy`), foreign live →
 * exit 2, stale/none → only with `--claim`.
 */
export async function resolveUiDevice(
	ctx: CommandContext,
	flags: UiDeviceFlags,
	check: UiLeaseCheck = { exclusive: flags.force !== true, borrow: flags.force === true }
): Promise<Result<UiDevice, UiError>> {
	const owner = resolveOwner(ctx);
	const named = fromFlags(ctx, flags);
	if (!named.success) return named;
	const platformFlag = flags.platform === undefined ? undefined : parsePlatform(flags.platform);
	if (platformFlag && !platformFlag.success) return fail(uiError("usage", platformFlag.error));
	let candidate: Candidate | "claim" | undefined = named.data ?? fromEnv(ctx.env);
	if (candidate === undefined) {
		const held = pickHeld(ctx, owner, flags, platformFlag?.data, check.pidAlive ?? processAlive);
		if (!held.success) return held;
		candidate = held.data;
	}
	if (candidate === "claim") return claimFresh(ctx, owner, flags);
	const onHost = hostLeaseOn(ctx, candidate.id);
	if (onHost) return leaseHostDevice(ctx, owner, onHost, candidate.source);
	const hosted = hostedRefusal(ctx, owner, candidate.id);
	if (hosted) return fail(hosted);
	return leaseCandidate(ctx, owner, candidate, flags.claim === true, check);
}
