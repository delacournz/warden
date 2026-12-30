import type { AdmissionVerdict, AdmissionView } from "@delacour/warden-core/claim";
import { isLeaseAlive, type PidAlive } from "@delacour/warden-core/liveness";
import type { HostOwner, Lease, Owner, QueueEntry } from "@delacour/warden-core/types";
import type { DirectState } from "./direct-listen";
import type { Measured } from "./measure";
import { decodeControl, type RelayPolicy } from "./relay-protocol";

/**
 * The runner policy the relay sends (`policy` frame), kept where the claims that must obey it can read it: the uplink
 * receives it, but a relay caller's `claim` runs in its own `__host-serve` child. So the uplink stores three rows in
 * the store's `meta` table, next to the enrollment pin: the policy, the latest 3-sample measured average (for the RAM
 * and CPU ceilings) and when the last `stat` went out (for `host doctor`). The policy applies to relay owners only
 * (a host owner with an `org`): local sessions and ssh grants are never limited by it. Light module: `claim` loads it
 * only for a relay caller.
 */

export const POLICY_META = "host_policy";
export const MEASURED_META = "host_measured";
export const STAT_SENT_META = "host_stat_sent";
export const DIRECT_META = "host_direct";

/** an average older than this (4 missed beats) is no reading: a stopped uplink never holds boots forever */
export const MEASURED_MAX_AGE_MS = 60_000;

export type HostPolicy = Omit<RelayPolicy, "t">;

/** No policy received yet: no caps. */
export const DEFAULT_POLICY: HostPolicy = { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false };

type MetaStore = { getMeta(key: string): string | undefined; setMeta(key: string, value: string): void };

function parseJson(raw: string | undefined): unknown {
	if (raw === undefined) return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Store a policy the codec already accepted. */
export function savePolicy(store: MetaStore, policy: RelayPolicy): void {
	const { t: _, ...rest } = policy;
	store.setMeta(POLICY_META, JSON.stringify(rest));
}

/** The stored policy, re-checked with the codec; nothing stored or anything malformed = {@link DEFAULT_POLICY}. */
export function readPolicy(store: Pick<MetaStore, "getMeta">): HostPolicy {
	const raw = parseJson(store.getMeta(POLICY_META));
	if (!isRecord(raw)) return DEFAULT_POLICY;
	const decoded = decodeControl(JSON.stringify({ ...raw, t: "policy" }));
	if (decoded?.t !== "policy") return DEFAULT_POLICY;
	const { t: _, ...policy } = decoded;
	return policy;
}

function pctOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function saveMeasured(store: MetaStore, average: Measured, now: number): void {
	store.setMeta(MEASURED_META, JSON.stringify({ ...average, at: now }));
}

/** The uplink's last 3-sample average, or undefined when there is none or it is older than {@link MEASURED_MAX_AGE_MS}. */
export function readMeasured(store: Pick<MetaStore, "getMeta">, now: number): Measured | undefined {
	const raw = parseJson(store.getMeta(MEASURED_META));
	if (!isRecord(raw) || typeof raw.at !== "number") return undefined;
	if (now - raw.at > MEASURED_MAX_AGE_MS || raw.at > now + MEASURED_MAX_AGE_MS) return undefined;
	return { memUsedPct: pctOrNull(raw.memUsedPct), cpuUsedPct: pctOrNull(raw.cpuUsedPct) };
}

export function saveStatSent(store: MetaStore, now: number): void {
	store.setMeta(STAT_SENT_META, String(now));
}

export function readStatSent(store: Pick<MetaStore, "getMeta">): number | undefined {
	const raw = store.getMeta(STAT_SENT_META);
	const n = raw === undefined ? Number.NaN : Number(raw);
	return Number.isFinite(n) ? n : undefined;
}

/** Whether the uplink listens on the tailnet, for `host doctor`. */
export function saveDirectState(store: MetaStore, state: DirectState): void {
	store.setMeta(DIRECT_META, JSON.stringify(state));
}

export function readDirectState(store: Pick<MetaStore, "getMeta">): DirectState | undefined {
	const raw = parseJson(store.getMeta(DIRECT_META));
	if (!isRecord(raw) || typeof raw.listening !== "boolean" || typeof raw.port !== "number") return undefined;
	const problem = raw.problem === "tailscale-down" || raw.problem === "cannot-listen" ? raw.problem : null;
	return { listening: raw.listening, port: raw.port, problem };
}

/** true when the policy sets any limit (a cap, a ceiling or exclusive use): what `golden ensure` refuses relay callers under */
export function hasLimits(policy: HostPolicy): boolean {
	return policy.maxDevices !== null || policy.maxMemPct !== null || policy.maxCpuPct !== null || policy.exclusive;
}

/** A caller the relay vouched for: a host owner with an org. ssh grants (no org) and local owners are not. */
export function isRelayOwner(owner: Owner): owner is HostOwner & { org: string } {
	return owner.kind === "host" && owner.org !== undefined;
}

/** a live simulator or emulator lease on this Mac (not a port, build, phone, cloud or other-Mac device) */
function liveLocalDevice(lease: Lease, now: number, pidAlive: PidAlive): boolean {
	return (
		lease.resource.kind === "device" && lease.resource.physical === undefined && isLeaseAlive(lease, now, pidAlive)
	);
}

/** Devices leased by relay owners on this Mac: what `maxDevices` counts. */
export function relayDeviceCount(leases: readonly Lease[], now: number, pidAlive: PidAlive): number {
	return leases.filter((l) => isRelayOwner(l.owner) && liveLocalDevice(l, now, pidAlive)).length;
}

/** Labels of the short leases `warden gc` holds on an idle device while it shuts down, deletes or cleans it. */
const GC_LEASE_LABELS: readonly string[] = ["gc-shutdown", "gc-ephemeral", "reclaiming"];

/**
 * This Mac's own `gc` tidying an idle device: nobody is using it. Never true of a relay or ssh caller's lease: a caller
 * picks its own `--label`, so the label alone would let one hide a device from `exclusive`.
 */
export function isOwnGc(lease: Lease): boolean {
	return lease.owner.kind !== "host" && lease.label !== undefined && GC_LEASE_LABELS.includes(lease.label);
}

/** The person behind an owner: a relay or ssh user by id; every local session is this Mac's own user. */
function personOf(owner: Owner): string {
	return owner.kind === "host" ? `host-user:${owner.user}` : "local";
}

/** true when `row` (another claim's queue row) is ahead of this claim: queued earlier, or at the same time with a lower id */
function queuedAhead(row: QueueEntry, view: AdmissionView): boolean {
	if (row.id === view.queueId) return false;
	if (row.enqueuedAt !== view.enqueuedAt) return row.enqueuedAt < view.enqueuedAt;
	return view.queueId === undefined || row.id < view.queueId;
}

/** the ceiling the measured average is over, as the claim error's reason; no reading never holds */
function ceilingHold(policy: HostPolicy, measured: Measured | undefined): AdmissionVerdict | undefined {
	if (measured === undefined) return undefined;
	const over = (value: number | null, ceiling: number | null) => value !== null && ceiling !== null && value > ceiling;
	if (over(measured.memUsedPct, policy.maxMemPct)) {
		return {
			kind: "hold",
			reason: "memory-pressure",
			message: `this runner's memory ceiling (${policy.maxMemPct}%) is reached`,
		};
	}
	if (over(measured.cpuUsedPct, policy.maxCpuPct)) {
		return {
			kind: "hold",
			reason: "host-load",
			message: `this runner's CPU ceiling (${policy.maxCpuPct}%) is reached`,
		};
	}
	return undefined;
}

/**
 * What the policy says about a relay owner's claim, asked by `claimDevices` under the store lock in the same
 * transaction as the lease insert (`ClaimInput.admission`), so two claims racing for the last place cannot both
 * pass. `exclusive` refuses at once while another person holds a device here or has a claim queued ahead of this
 * one (no name, no count). `maxDevices` holds the claim (`NO_CAPACITY[cpu-budget]` when `--wait` runs out); a cap
 * of 0 holds even on an empty host. The RAM/CPU ceilings hold new boots (`memory-pressure` / `host-load`), never
 * a claim that only reuses booted devices. `updating` holds every claim until the new version runs.
 */
export function policyAdmission(input: {
	policy: HostPolicy;
	measured: Measured | undefined;
	owner: Owner;
	view: AdmissionView;
	pidAlive: PidAlive;
	/** the runner is emptying to update itself (`update-record.ts`) */
	updating?: boolean;
}): AdmissionVerdict | undefined {
	const { policy, owner, view, pidAlive } = input;
	if (input.updating) {
		// an older laptop or relay drops a reason it does not know, so this borrows the closest one
		return { kind: "hold", reason: "cpu-budget", message: "this runner is about to update warden" };
	}
	if (policy.exclusive) {
		const me = personOf(owner);
		const holds = view.leases.some(
			(l) => liveLocalDevice(l, view.now, pidAlive) && !isOwnGc(l) && personOf(l.owner) !== me
		);
		const queued = view.queue.some((row) => personOf(row.owner) !== me && queuedAhead(row, view));
		if (holds || queued) {
			return {
				kind: "refuse",
				message: "this runner is exclusive and another user is using it now: try again later",
			};
		}
	}
	if (
		policy.maxDevices !== null &&
		relayDeviceCount(view.leases, view.now, pidAlive) + view.devices > policy.maxDevices
	) {
		return {
			kind: "hold",
			reason: "cpu-budget",
			message: `this runner's device cap (${policy.maxDevices}) is reached`,
		};
	}
	return view.boots > 0 ? ceilingHold(policy, input.measured) : undefined;
}
