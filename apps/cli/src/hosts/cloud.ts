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
			"this account has no runners yet: enroll a Mac with warden host enroll (the code is in the web app), or start a hosted one"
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
			...(pin.account !== undefined ? { account: pin.account } : {}),
			...(pin.organization !== undefined ? { organization: pin.organization } : {}),
		},
		...(host.expiresAt !== undefined ? { expiresAt: host.expiresAt } : {}),
		...(isManaged(host) ? { managed: true as const } : {}),
		addedAt: now,
	};
}

/** The runner called exactly `name` (no fallback to the only one: a typo must not pin some other runner). */
export function findRunner(hosts: readonly RelayHost[], name: string): RelayHost | undefined {
	return hosts.find((h) => h.name === name);
}

/** `--host auto` and `host add auto` would clash: it is never a host name. */
export const AUTO_HOST = "auto";

/** `claim --host cloud` starts a cloud runner: reserved like `auto`. */
export const CLOUD_HOST = "cloud";

export function isReservedHostName(name: string): boolean {
	return name === AUTO_HOST || name === CLOUD_HOST;
}

/** A runner warden started in a cloud workspace (or one whose provider this warden cannot tell). */
export function isManaged(h: RelayHost): boolean {
	return h.managed !== undefined || (h.provider !== undefined && h.provider !== "self_hosted");
}

/** Anything a newer server says that this warden cannot read: such a runner is never used. */
export function unknownWhy(h: RelayHost): string | undefined {
	const unknown = [h.provider, h.os, h.arch, h.managed?.state].includes("unknown");
	return unknown ? "reports something this version does not know: update warden (warden update)" : undefined;
}

/**
 * Whether the runner's operating system fits `platform`. iOS needs a Mac, and a self-hosted runner that reports no os is
 * one. Android on a cloud runner needs Linux (cloud Macs have no nested virtualization).
 */
export function osWhy(h: RelayHost, platform: Platform): string | undefined {
	const os = h.os ?? (isManaged(h) ? undefined : "darwin");
	const wanted = platform === "ios" ? "darwin" : isManaged(h) ? "linux" : undefined;
	if (wanted === undefined || os === wanted) return undefined;
	if (os === undefined) return "did not report its operating system";
	return `runs ${os}: ${platform === "ios" ? "iOS simulators need a Mac" : "Android on a cloud runner needs Linux"}`;
}

/** Why a cloud runner takes no new claim: only a connected one whose instance is `online` does. */
function cloudWhy(h: RelayHost): string | undefined {
	if (!isManaged(h)) return undefined;
	if (h.managed === undefined) return "did not report the state of its cloud instance";
	if (h.managed.state !== "online") return `its cloud instance is ${h.managed.state}`;
	return statusWhy(h);
}

function statusWhy(h: RelayHost): string | undefined {
	if (h.status === "offline") return "offline";
	if (h.status === "pending") return "not connected yet";
	if (h.status === "paused") return "paused by an organization admin";
	return undefined;
}

/**
 * Why a runner named for `platform` must not be claimed on. A self-hosted one is only checked for what it is (its
 * status is the dial's to report); a cloud runner for its instance too.
 */
export function refusedWhy(h: RelayHost, platform: Platform): string | undefined {
	return unknownWhy(h) ?? osWhy(h, platform) ?? cloudWhy(h);
}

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

/** Why `--host auto` cannot use this runner for `platform`, or undefined when it can. */
export function unusableWhy(h: RelayHost, platform: Platform): string | undefined {
	const why = refusedWhy(h, platform) ?? statusWhy(h);
	if (why !== undefined) return why;
	const blocked = h.capacity?.blocked[platform];
	if (blocked !== null && blocked !== undefined) return `at capacity for ${platform} (${blocked})`;
	return undefined;
}

export type AutoPick =
	| { kind: "picked"; host: RelayHost; ranked: RelayHost[] }
	| { kind: "none"; reasons: Array<{ name: string; why: string }> };

/**
 * Usable first by: self-hosted before cloud (which costs money while it runs), a stat (no stat yet goes last), not maybe at the device cap (`runnerMayBeCapped`), most free slots
 * (the cpu budget's for a maybe-capped runner), lowest measured RAM %, name.
 */
function compareRunners(a: RelayHost, b: RelayHost): number {
	if (isManaged(a) !== isManaged(b)) return isManaged(a) ? 1 : -1;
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
