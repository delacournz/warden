import { injectStatePath, switchOffKeychainAcl } from "@delacour/warden-core/conditions/inject-state";
import { DEFAULT_TTL_MS } from "@delacour/warden-core/config.defaults";
import { bunExec, type Exec } from "@delacour/warden-core/exec";
import { isLeaseAlive, type PidAlive } from "@delacour/warden-core/liveness";
import {
	describeOwnerFor,
	LOCAL_VIEW,
	type OwnerView,
	ownerLocationFor,
	ownerViewFor,
	type TagSalts,
} from "@delacour/warden-core/owner-view";
import { type ReclaimMode, resolveReclaim } from "@delacour/warden-core/reclaim";
import { ownerKey, type Store, wardenHome } from "@delacour/warden-core/store";
import {
	type DeviceResource,
	type Lease,
	type Owner,
	type Platform,
	resourceKey,
	sameOwner,
} from "@delacour/warden-core/types";
import { ok, type Result } from "@delacour/warden-types/result";
import { hasConditions, undoLeaseConditions } from "./lease-conditions";

/**
 * Why a caller may not use a device: someone else holds it (`device_foreign`), a live warden process holds the
 * caller's own lease (`device_busy`, only for `exclusive` callers) or nobody does (`device_not_leased`).
 */
export type DeviceLeaseError = {
	code: "device_foreign" | "device_busy" | "device_not_leased";
	message: string;
	/** `device_foreign` on a lease a user (a shell, not an agent or CI) holds: `borrow` would have passed it */
	borrowable?: true;
	/** the refusing lease's id, when there is one */
	leaseId?: string;
};

/**
 * `own` = already the caller's (heartbeat); `attached` = the caller's shared lease a live `warden dev` holds (used
 * beside it: no heartbeat, never released by the caller); `borrowed` = a live lease the user holds from another shell,
 * used with `borrow` (same rules as `attached`: the holder keeps it); `reclaimed` = a stale lease was replaced;
 * `leased` = was free.
 */
export type CallerLease = { lease: Lease; action: "own" | "attached" | "borrowed" | "reclaimed" | "leased" };

export type EnsureLeaseOptions = {
	now: number;
	pidAlive: PidAlive;
	/** false: only an own lease passes; true: a stale or missing lease is taken over */
	claim: boolean;
	label: string;
	/** device name stored on a new lease (default: the device record's name, else the id) */
	name?: string;
	/** lease liveness pid (user owners: their shell) */
	pid?: number;
	/** the caller is about to boot the device — theirs to shut down on release */
	bootedByOwner?: boolean;
	ttlMs?: number;
	/**
	 * Refuse an own lease whose `pid` is a live process other than `pid` (a running `warden e2e` / `batch` /
	 * `run` holds it) with `device_busy`. `warden ui` sets it unless `--force`; the hook does not. A `shared` lease
	 * (`warden dev`) is never busy: the caller attaches to it, exclusive or not.
	 */
	exclusive?: boolean;
	/**
	 * Use a live lease a `user` owner holds (the user's other shell, e.g. its `warden dev`) as is: no heartbeat, no
	 * takeover, never released by the caller → `borrowed`. Agent and CI leases stay `device_foreign`. `warden ui --force`.
	 */
	borrow?: boolean;
	/** a real phone: stamped on a lease this call creates (an existing lease keeps what it has) */
	physical?: DeviceResource["physical"];
	/** warden's home (`wardenHome(env)`): a takeover switches the Keychain ACL shim off in the device's inject state */
	home: string;
	/** a takeover could not switch the shim off; the lease stands */
	onNote?: (note: string) => void;
};

/**
 * Message shown to the model/user when a device is held by someone else. `view` is who reads it: a remote caller
 * (`__host-serve`) sees the holder only as `other <hash>`, with no location.
 */
export function blockMessage(id: string, platform: Platform, owner: Owner, view: OwnerView = LOCAL_VIEW): string {
	const where = ownerLocationFor(owner, view);
	const noun = platform === "ios" ? "udid" : "serial";
	return `device ${id} leased by ${describeOwnerFor(owner, view)}${where ? ` (${where})` : ""} — run \`warden claim ${platform}\` and use the returned ${noun}`;
}

/** Message for `device_busy`: who holds the device, the holding pid and the lease label. */
export function busyMessage(lease: Lease, salts: TagSalts): string {
	const name = lease.resource.kind === "device" ? lease.resource.name : undefined;
	const id = lease.resource.kind === "device" ? lease.resource.id : lease.id;
	const holder = [`pid ${lease.pid}`, lease.label].filter((part): part is string => Boolean(part)).join(", ");
	const device = name && name !== id ? `${name} (${id})` : id;
	return `device ${device} is in use by ${describeOwnerFor(lease.owner, ownerViewFor(lease.owner, salts))} (${holder}); re-run with --force to drive it anyway`;
}

/** An own lease another live process holds: its pid is set, is not the caller's liveness pid, and is alive. */
function heldByOtherProcess(lease: Lease, opts: EnsureLeaseOptions): boolean {
	return lease.pid !== undefined && lease.pid !== opts.pid && opts.pidAlive(lease.pid);
}

/** Why nobody holds `id`: no lease, one that went stale, or the caller's own from before a restart. */
function notLeasedMessage(salts: TagSalts, existing: Lease | undefined, id: string, caller: Owner): string {
	if (existing === undefined) return `device ${id} is not leased`;
	if (existing.endedByReboot && sameOwner(existing.owner, caller)) {
		return `your lease on device ${id} ended when this machine restarted`;
	}
	return `device ${id} has a stale lease (${describeOwnerFor(existing.owner, ownerViewFor(caller, salts))})`;
}

/**
 * The one lease check for a caller using a device (`warden ui`), atomically:
 * own lease → heartbeat (with `exclusive`, one a live warden process holds → `device_busy`; a shared
 * `warden dev` lease → `attached`), unless it is from an earlier boot (then stale); another live owner → `device_foreign`; stale or missing → taken over when `claim`, else `device_not_leased`.
 * A takeover (`reclaimed` / `leased`) of an iOS device switches the Keychain ACL shim off: the lease it replaces ended
 * without a release (expired, or none), so nothing else did, and the new holder never inherits its prompts.
 */
export function ensureCallerLease(
	store: Store,
	owner: Owner,
	platform: Platform,
	id: string,
	opts: EnsureLeaseOptions
): Result<CallerLease, DeviceLeaseError> {
	const probe: DeviceResource = { kind: "device", platform, id, name: opts.name ?? id };
	const result = store.transaction((): Result<CallerLease, DeviceLeaseError> => {
		const existing = store.findLeaseByResource(probe);
		if (existing && !existing.endedByReboot && sameOwner(existing.owner, owner)) return ownLease(store, existing, opts);
		if (existing && isLeaseAlive(existing, opts.now, opts.pidAlive))
			return foreignLease(store, existing, id, platform, owner, opts);
		if (!opts.claim) {
			return {
				success: false,
				error: {
					code: "device_not_leased",
					message: notLeasedMessage(store, existing, id, owner),
				},
			};
		}
		if (existing) store.deleteLeases([existing.id], { type: "expired", now: opts.now });
		return ok({ lease: insertCallerLease(store, owner, probe, opts), action: existing ? "reclaimed" : "leased" });
	});
	const takenOver = result.success && (result.data.action === "reclaimed" || result.data.action === "leased");
	if (takenOver && platform === "ios") {
		const failed = switchOffKeychainAcl(injectStatePath(opts.home, id));
		if (failed) opts.onNote?.(failed);
	}
	return result;
}

/** Whether `caller` may borrow another owner's lease: only one a user's shell holds, and never a caller on another Mac. */
export function isBorrowable(lease: Lease, caller: Owner): boolean {
	return lease.owner.kind === "user" && caller.kind !== "host";
}

/**
 * A live lease another owner holds: borrowed when a user holds it and `borrow` is set, else `device_foreign`. Only a
 * local caller may borrow or is told the lease id; a remote caller (`__host-serve`) sees the holder as `other <hash>`.
 */
function foreignLease(
	store: Store,
	existing: Lease,
	id: string,
	platform: Platform,
	caller: Owner,
	opts: EnsureLeaseOptions
): Result<CallerLease, DeviceLeaseError> {
	const view = ownerViewFor(caller, store);
	const userHeld = isBorrowable(existing, caller);
	if (userHeld && opts.borrow) return ok({ lease: existing, action: "borrowed" });
	return {
		success: false,
		error: {
			code: "device_foreign",
			message: blockMessage(id, platform, existing.owner, view),
			...(userHeld ? { borrowable: true as const, leaseId: existing.id } : {}),
		},
	};
}

/**
 * The caller's own lease. Held by another live process: shared (`warden dev`) → `attached` (its holder keeps the
 * heartbeat), else with `exclusive` → `device_busy`. Otherwise heartbeat it.
 */
function ownLease(store: Store, existing: Lease, opts: EnsureLeaseOptions): Result<CallerLease, DeviceLeaseError> {
	const held = heldByOtherProcess(existing, opts);
	if (held && existing.shared) return ok({ lease: existing, action: "attached" });
	if (opts.exclusive && held) {
		return { success: false, error: { code: "device_busy", message: busyMessage(existing, store) } };
	}
	store.heartbeat([existing.id], opts.now);
	return ok({ lease: { ...existing, heartbeatAt: opts.now }, action: "own" });
}

function insertCallerLease(store: Store, owner: Owner, probe: DeviceResource, opts: EnsureLeaseOptions): Lease {
	const known = store.listDevices(probe.platform).find((d) => d.id === probe.id);
	const lease = store.insertLease(
		{
			resource: {
				...probe,
				name: opts.name ?? known?.name ?? probe.id,
				...(opts.physical !== undefined ? { physical: opts.physical } : {}),
			},
			owner,
			ttlMs: opts.ttlMs ?? DEFAULT_TTL_MS,
			label: opts.label,
			...(opts.pid !== undefined ? { pid: opts.pid } : {}),
			...(opts.bootedByOwner ? { bootedByOwner: true } : {}),
		},
		opts.now
	);
	store.recordEvent({
		at: opts.now,
		type: "granted",
		data: {
			platform: probe.platform,
			...(known?.profile !== undefined ? { profile: known.profile } : {}),
			deviceId: probe.id,
			deviceName: opts.name ?? known?.name ?? probe.id,
			action: "leased",
			waitMs: 0,
		},
		leaseId: lease.id,
		resourceKey: resourceKey(lease.resource),
		ownerKey: ownerKey(owner),
		...(opts.label !== undefined ? { label: opts.label } : {}),
	});
	return lease;
}

/** What `releaseDevices` needs from a command/hook context. */
export type ReleaseHost = {
	store: () => Store;
	now: () => number;
	/** runs the condition resets (default: the real one) */
	exec?: Exec;
	env?: Record<string, string | undefined>;
	/** where a failed condition reset is reported when `onNote` is not given */
	err?: (line: string) => void;
};

export type ReleaseOptions = {
	/** runs per released device lease after it is deleted (teardown hook; failures are swallowed) */
	after?: ((udid: string) => Promise<void>) | undefined;
	/** mark the devices used now (default true; gc/cleanup paths pass false) */
	touch?: boolean;
	/** re-checked inside the transaction: leases it rejects are left alone (gc: still stale?) */
	only?: (lease: Lease) => boolean;
	/** a condition reset that failed (the release still goes ahead) */
	onNote?: (note: string) => void;
	/**
	 * Nobody has asked the far side of a lease on a device elsewhere: record its release as owed, in the same
	 * transaction as the delete. `shutdown: false` leaves a host's device up there.
	 */
	owe?: { shutdown: boolean };
	/** what the lease history records: `released` (default), or `expired` for leases gc reclaims as stale */
	end?: "released" | "expired";
	/**
	 * `reclaim` from config (suite / preset / top-level); falls back to `WARDEN_RECLAIM`, then `none`. Applies only to
	 * a normal release of used devices: not with `touch: false` (cleanup paths) or `end: "expired"` (gc's stale leases).
	 */
	reclaim?: ReclaimMode | undefined;
};

/** The reclaim mode this release runs, `none` for the paths that never reclaim. */
function reclaimModeOf(host: ReleaseHost, opts: ReleaseOptions): ReclaimMode {
	if (opts.touch === false || opts.end === "expired") return "none";
	return resolveReclaim({ config: opts.reclaim, env: host.env ?? {} });
}

/** After the delete: report what reclaim skipped, then reclaim the held devices and drop their `reclaiming` leases. */
async function runReclaimPhase(
	host: ReleaseHost,
	opts: ReleaseOptions,
	mode: Exclude<ReclaimMode, "none">,
	reclaim: typeof import("./reclaim"),
	held: readonly import("./reclaim").ReclaimHold[],
	skipNotes: readonly string[]
): Promise<void> {
	const report = opts.onNote ?? ((n: string) => host.err?.(`warden: ${n}`));
	for (const note of skipNotes) report(note);
	if (held.length === 0) return;
	const { stopHelperAfter } = await import("./agent-ui/stop-helper-after");
	const env = host.env ?? {};
	const notes = await reclaim.runReclaims(
		{ store: host.store, now: host.now, exec: host.exec ?? bunExec, env },
		held,
		mode,
		stopHelperAfter({ env, now: host.now, err: host.err ?? (() => undefined) })
	);
	for (const note of notes) report(note);
}

/**
 * The Keychain ACL shim is the lease's: `ui open` / `dev --keychain-acl` switch it on without a condition record, so
 * each released iOS device lease switches it off here (a file read per lease; nothing loaded), or the next lease on
 * the simulator would inherit prompts it never asked for. A failure is a note; the release goes ahead. A lease deleted
 * without a release (expired, evicted) is covered by the next claim of the simulator (core `claim.ts`).
 */
function switchOffKeychainAclFor(host: ReleaseHost, leaseIds: readonly string[], opts: ReleaseOptions): void {
	const store = host.store();
	const home = wardenHome(host.env ?? process.env);
	for (const lease of leaseIds.flatMap((id) => store.getLease(id) ?? [])) {
		const target = lease.resource;
		if (target.kind !== "device" || target.platform !== "ios" || !(opts.only?.(lease) ?? true)) continue;
		const failed = switchOffKeychainAcl(injectStatePath(home, target.id));
		if (failed) (opts.onNote ?? ((note: string) => host.err?.(`warden: ${note}`)))(failed);
	}
}

/** `ReleaseOptions.owe`, for the leases being deleted (call inside the delete's transaction). */
function oweFarSides(host: ReleaseHost, leases: readonly Lease[], owe: ReleaseOptions["owe"]): void {
	if (owe === undefined) return;
	for (const lease of leases) host.store().queueFarRelease(lease, host.now(), owe);
}

/**
 * The single CLI choke point for deleting leases (devices, ports …). A device lease with conditions set
 * (network, location …) has them undone first, while it is still held; without any, the delete happens
 * synchronously, before the first await. `after` then runs per device lease. Unknown ids are skipped.
 * Returns the leases that existed.
 */
export async function releaseDevices(
	host: ReleaseHost,
	leaseIds: readonly string[],
	opts: ReleaseOptions = {}
): Promise<Lease[]> {
	const store = host.store();
	const conditioned = leaseIds
		.flatMap((id) => store.getLease(id) ?? [])
		.filter((l) => (opts.only?.(l) ?? true) && hasConditions(host, l));
	if (conditioned.length > 0) {
		const report = opts.onNote ?? ((note: string) => host.err?.(`warden: ${note}`));
		const notes = await Promise.all(conditioned.map((l) => undoLeaseConditions(host, l)));
		for (const note of notes.flat()) report(note);
	}
	switchOffKeychainAclFor(host, leaseIds, opts);
	const mode = reclaimModeOf(host, opts);
	const reclaim = mode === "none" ? undefined : await import("./reclaim");
	let held: import("./reclaim").ReclaimHold[] = [];
	const skipNotes: string[] = [];
	const leases = store.transaction(() => {
		const found = leaseIds.flatMap((id) => store.getLease(id) ?? []).filter((l) => opts.only?.(l) ?? true);
		store.deleteLeases(
			found.map((l) => l.id),
			{ type: opts.end ?? "released", now: host.now() }
		);
		oweFarSides(host, found, opts.owe);
		if (opts.touch !== false) {
			const now = host.now();
			for (const l of found)
				if (l.resource.kind === "device") store.touchDevice(l.resource.platform, l.resource.id, now);
		}
		if (reclaim !== undefined) {
			const planned = reclaim.holdForReclaim(store, found, host.now());
			held = planned.holds;
			skipNotes.push(...planned.notes);
		}
		return found;
	});
	const after = opts.after;
	if (after) {
		await Promise.all(
			leases.flatMap((l) =>
				l.resource.kind === "device"
					? [
							Promise.resolve(l.resource.id)
								.then(after)
								.catch(() => undefined),
						]
					: []
			)
		);
	}
	if (reclaim !== undefined && mode !== "none") await runReclaimPhase(host, opts, mode, reclaim, held, skipNotes);
	return leases;
}
