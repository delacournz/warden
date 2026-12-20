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
		return err("this account has no relayed hosts yet: run warden host uplink on the Mac (or start a hosted one)");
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
			...(pin.account !== undefined ? { account: pin.account } : {}),
			...(pin.organization !== undefined ? { organization: pin.organization } : {}),
		},
		...(host.expiresAt !== undefined ? { expiresAt: host.expiresAt } : {}),
		addedAt: now,
	};
}

/** The runner called exactly `name` (no fallback to the only one: a typo must not pin some other runner). */
export function findRunner(hosts: readonly RelayHost[], name: string): RelayHost | undefined {
	return hosts.find((h) => h.name === name);
}

/** `--host auto` and `host add auto` would clash: it is never a host name. */
export const AUTO_HOST = "auto";

const booted = (h: RelayHost): number =>
	h.capacity === undefined ? 0 : h.capacity.usage.ios.booted + h.capacity.usage.android.booted;

/**
 * Devices the runner can still start, from its last `stat`: the admin's device cap (`policy.maxDevices` minus booted)
 * and the cpu budget (`min(budget.cpu, budget.maxUnits)` minus the units in use), whichever is tighter.
 * Undefined with no stat yet.
 */
export function runnerFreeSlots(h: RelayHost): number | undefined {
	const c = h.capacity;
	if (c === undefined) return undefined;
	const budget = Math.floor(Math.min(c.budget.cpu, c.budget.maxUnits ?? Number.POSITIVE_INFINITY) - c.usage.units);
	const max = h.policy?.maxDevices;
	const cap = max === null || max === undefined ? Number.POSITIVE_INFINITY : max - booted(h);
	return Math.max(0, Math.min(budget, cap));
}

/** Why `--host auto` cannot use this runner for `platform`, or undefined when it can. */
export function unusableWhy(h: RelayHost, platform: Platform): string | undefined {
	if (h.status === "offline") return "offline";
	if (h.status === "pending") return "not connected yet";
	if (h.status === "paused") return "paused by an organization admin";
	const blocked = h.capacity?.blocked[platform];
	if (blocked !== null && blocked !== undefined) return `at capacity for ${platform} (${blocked})`;
	const max = h.policy?.maxDevices;
	if (h.capacity !== undefined && max !== null && max !== undefined && booted(h) >= max) {
		return `at capacity (${booted(h)} of ${max} devices)`;
	}
	return undefined;
}

export type AutoPick =
	| { kind: "picked"; host: RelayHost; ranked: RelayHost[] }
	| { kind: "none"; reasons: Array<{ name: string; why: string }> };

/** Usable first by most free slots, then lowest measured RAM %, then name; a runner with no stat yet goes last. */
function compareRunners(a: RelayHost, b: RelayHost): number {
	const slotsA = runnerFreeSlots(a);
	const slotsB = runnerFreeSlots(b);
	if ((slotsA === undefined) !== (slotsB === undefined)) return slotsA === undefined ? 1 : -1;
	if (slotsA !== undefined && slotsB !== undefined && slotsA !== slotsB) return slotsB - slotsA;
	const ram = (h: RelayHost) => h.capacity?.measured.memUsedPct ?? Number.POSITIVE_INFINITY;
	if (ram(a) !== ram(b)) return ram(a) < ram(b) ? -1 : 1;
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** `--host auto`: the best online runner for `platform`, or why each one is unusable. */
export function pickAutoRunner(hosts: readonly RelayHost[], platform: Platform): AutoPick {
	const usable = hosts.filter((h) => unusableWhy(h, platform) === undefined).sort(compareRunners);
	const [best] = usable;
	if (best !== undefined) return { kind: "picked", host: best, ranked: usable };
	return {
		kind: "none",
		reasons: hosts.map((h) => ({ name: h.name, why: unusableWhy(h, platform) ?? "unusable" })),
	};
}
