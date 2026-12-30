import type { HostRecord } from "@delacour/warden-core/hosts/registry";
import type { Platform } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { RelayHost } from "../remote/api.types";

/**
 * Runners reached through the relay with this laptop's `warden login` session instead of ssh (`warden host add
 * <name> --cloud`, or found by name in the organization's runners, or picked by `--host auto`). Same allowlist and
 * leases either way.
 */

/** `--host-id`, else the host warden-api calls `name`, else the only one. */
export function pickRelayHost(
	hosts: readonly RelayHost[],
	name: string,
	hostId: string | undefined
): Result<RelayHost> {
	const known = hosts.map((h) => `${h.id} (${h.name})`).join(", ");
	if (hostId !== undefined) {
		const byId = hosts.find((h) => h.id === hostId);
		return byId ? ok(byId) : err(`--host-id ${hostId}: not one of this account's hosts: ${known || "none"}`);
	}
	const byName = hosts.filter((h) => h.name === name);
	if (byName.length === 1 && byName[0]) return ok(byName[0]);
	if (hosts.length === 1 && hosts[0]) return ok(hosts[0]);
	if (hosts.length === 0) {
		return err(
			"this account has no runners yet: enroll a machine with warden host enroll (the code is in the web app), or start a hosted one"
		);
	}
	return err(`which host? pick one with --host-id: ${known}`);
}

export type RelayPin = { apiUrl: string; account?: string; organization?: string };

export function cloudRecord(name: string, host: RelayHost, pin: RelayPin, now: number): HostRecord {
	return {
		name,
		ssh: { hostname: "relay" },
		relay: {
			apiUrl: pin.apiUrl,
			hostId: host.id,
			...(host.relayUrl !== undefined ? { relayUrl: host.relayUrl } : {}),
			...(host.network !== undefined ? { network: host.network } : {}),
			...(pin.account !== undefined ? { account: pin.account } : {}),
			...(pin.organization !== undefined ? { organization: pin.organization } : {}),
		},
		...(host.expiresAt !== undefined ? { expiresAt: host.expiresAt } : {}),
		...(host.provider === "managed" ? { managed: true as const } : {}),
		addedAt: now,
	};
}

/** The runner called exactly `name` (no fallback to the only one: a typo must not pin some other runner). */
export function findRunner(hosts: readonly RelayHost[], name: string): RelayHost | undefined {
	return hosts.find((h) => h.name === name);
}

/** `--host auto` and `host add auto` would clash: it is never a host name. */
export const AUTO_HOST = "auto";

/** `--host cloud`: a Warden Mac, always (`warden-mac.ts`). Reserved like `auto`. */
export const CLOUD_HOST = "cloud";

/** Both can end on a relayed runner whose name nobody typed. */
export const isPickedHost = (name: string): boolean => name === AUTO_HOST || name === CLOUD_HOST;

const booted = (h: RelayHost): number =>
	h.capacity === undefined ? 0 : h.capacity.usage.ios.booted + h.capacity.usage.android.booted;

/** Devices the cpu budget still allows (`min(budget.cpu, budget.maxUnits)` minus the units in use). */
function budgetSlots(c: NonNullable<RelayHost["capacity"]>): number {
	return Math.max(0, Math.floor(Math.min(c.budget.cpu, c.budget.maxUnits ?? Number.POSITIVE_INFINITY) - c.usage.units));
}

/**
 * The runner may be at its device cap. `policy.maxDevices` counts relay callers' devices only, while the stat counts
 * every booted one (the owner's own sims too), so at or over the cap here the runner may still admit a claim: it
 * decides. `--host auto` ranks such a runner lower and never skips it for the cap.
 */
export function runnerMayBeCapped(h: RelayHost): boolean {
	const max = h.policy?.maxDevices;
	return h.capacity !== undefined && max !== null && max !== undefined && booted(h) >= max;
}

/**
 * Devices the runner can at least still start, from its last `stat`: the device cap (`policy.maxDevices` minus every
 * booted device, a lower bound since the cap counts relay callers' devices only) and the cpu budget, whichever is
 * tighter. Undefined with no stat yet.
 */
export function runnerFreeSlots(h: RelayHost): number | undefined {
	const c = h.capacity;
	if (c === undefined) return undefined;
	const max = h.policy?.maxDevices;
	const cap = max === null || max === undefined ? Number.POSITIVE_INFINITY : max - booted(h);
	return Math.max(0, Math.min(budgetSlots(c), cap));
}

/**
 * Why nobody can reach a Tailscale only runner now, though it is online. A runner that just connected is
 * `update_required` until it reports, so that says to wait first. No `direct` (an older API) = not known, so usable.
 */
function unreachableWhy(h: RelayHost): string | undefined {
	if (h.network !== "tailnet") return undefined;
	if (h.direct === "no_address") return "has reported no Tailscale address (warden host doctor on it says why)";
	if (h.direct === "update_required") return "has not reported Tailscale yet (if this lasts, update warden on it)";
	return undefined;
}

/** Whether the runner can never run `platform`: iOS simulators need a Mac. An OS it has not named is taken for one. */
export function cannotRun(h: RelayHost, platform: Platform): boolean {
	return platform === "ios" && h.os !== undefined && h.os !== "darwin";
}

/** Why `--host auto` cannot use this runner for `platform`, or undefined when it can. */
export function unusableWhy(h: RelayHost, platform: Platform): string | undefined {
	if (cannotRun(h, platform)) return "runs Android emulators only";
	if (h.status === "offline") return "offline";
	if (h.status === "pending") return "not connected yet";
	if (h.status === "paused") return "paused by an organization admin";
	if (h.overLimit) return "over the runner limit without a Pro or Team plan";
	const unreachable = unreachableWhy(h);
	if (unreachable !== undefined) return unreachable;
	// `blocked` is reported either way: a runner that does not enforce its budget still takes the claim
	const blocked = h.capacity?.enforced ? h.capacity.blocked[platform] : undefined;
	if (blocked !== null && blocked !== undefined) return `at capacity for ${platform} (${blocked})`;
	return undefined;
}

export type AutoPick =
	| { kind: "picked"; host: RelayHost; ranked: RelayHost[] }
	| { kind: "none"; reasons: Array<{ name: string; why: string }> };

/**
 * Usable first by: a stat (no stat yet goes last), not maybe at the device cap (`runnerMayBeCapped`), most free slots
 * (the cpu budget's for a maybe-capped runner), lowest measured RAM %, name.
 */
function compareRunners(a: RelayHost, b: RelayHost): number {
	if ((a.capacity === undefined) !== (b.capacity === undefined)) return a.capacity === undefined ? 1 : -1;
	if (a.capacity === undefined || b.capacity === undefined) return byName(a, b);
	if (runnerMayBeCapped(a) !== runnerMayBeCapped(b)) return runnerMayBeCapped(a) ? 1 : -1;
	const slots = (h: RelayHost, c: NonNullable<RelayHost["capacity"]>) =>
		runnerMayBeCapped(h) ? budgetSlots(c) : (runnerFreeSlots(h) ?? 0);
	const slotsA = slots(a, a.capacity);
	const slotsB = slots(b, b.capacity);
	if (slotsA !== slotsB) return slotsB - slotsA;
	const ram = (c: NonNullable<RelayHost["capacity"]>) => c.measured.memUsedPct ?? Number.POSITIVE_INFINITY;
	if (ram(a.capacity) !== ram(b.capacity)) return ram(a.capacity) < ram(b.capacity) ? -1 : 1;
	return byName(a, b);
}

function byName(a: RelayHost, b: RelayHost): number {
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** The Warden Mac on the list that takes iOS claims now, ranked as runners are; undefined when none does. */
export function pickOnlineMac(listed: readonly RelayHost[]): RelayHost | undefined {
	const takes = (h: RelayHost) => h.managed?.state === "online" && unusableWhy(h, "ios") === undefined;
	return listed.filter((h) => h.provider === "managed" && takes(h)).sort(compareRunners)[0];
}

/**
 * `--host auto`: the best online runner for `platform`, or why each one is unusable. Only Macs somebody enrolled: a
 * Warden Mac is asked for (`acquireMac`), never picked from the list, or it could stop before the claim arrives.
 */
export function pickAutoRunner(listed: readonly RelayHost[], platform: Platform): AutoPick {
	const hosts = listed.filter((h) => h.provider === undefined);
	const usable = hosts.filter((h) => unusableWhy(h, platform) === undefined).sort(compareRunners);
	const [best] = usable;
	if (best !== undefined) return { kind: "picked", host: best, ranked: usable };
	return {
		kind: "none",
		reasons: hosts.map((h) => ({ name: h.name, why: unusableWhy(h, platform) ?? "unusable" })),
	};
}
