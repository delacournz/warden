import { hostBudget } from "@delacour/warden-core/capacity";
import { isLeaseAlive, type PidAlive } from "@delacour/warden-core/liveness";
import type { WaitReason } from "@delacour/warden-core/queue";
import type { Lease, Owner, Resource } from "@delacour/warden-core/types";
import {
	budgetReport,
	type CapacityInputs,
	capacityFigures,
	hostReport,
	readCapacityInputs,
	usageTotalReport,
} from "../capacity-deps";
import { queueSummary } from "../commands/queue";
import type { CommandContext } from "../context";
import { clampPct, type Measured } from "./measure";
import { type RelayStat, STAT_INTERVAL_MS, STAT_JITTER } from "./relay-protocol";

/** What the host measured, 0–100, null = no reading: `createMeasurer().sample().latest` (`measure.ts`). */
export type MeasuredUsage = Measured;

/** Everything `buildStat` reads, already gathered: it does no I/O. */
export type StatInput = {
	capacity: CapacityInputs;
	/** the waiting claims (`store.listQueue()`); only `reason` is read */
	queue: readonly { reason?: WaitReason }[];
	/** every lease in the store (`store.listLeases()`) */
	leases: readonly Lease[];
	now: number;
	pidAlive: PidAlive;
	measured: MeasuredUsage;
};

/**
 * Who counts as one user for `activeOwners`. A host owner is machine id + user (+ org); only `user` names the person,
 * so a relay or ssh laptop (`kind: "host"`) is its `user` id: one user on two laptops, or in two orgs, is one owner,
 * while two users of one org are two. Every local owner (agent session, shell, CI run) is this Mac's own login user,
 * so together they are one owner.
 */
export function ownerIdentity(owner: Owner): string {
	return owner.kind === "host" ? `host-user:${owner.user}` : "local";
}

/**
 * A lease of a simulator or emulator on this Mac. Port and build leases, real phones (`physical`), hosted cloud
 * devices (`remote-device`) and devices on another Mac (`host-device`) are not.
 */
function isLocalVirtualDevice(resource: Resource): boolean {
	return resource.kind === "device" && resource.physical === undefined;
}

/**
 * Distinct users (`ownerIdentity`) holding a live simulator or emulator lease on this Mac. An owner holding only
 * port or build leases is not active.
 */
export function activeOwners(leases: readonly Lease[], now: number, pidAlive: PidAlive): number {
	const users = new Set<string>();
	for (const lease of leases) {
		if (isLocalVirtualDevice(lease.resource) && isLeaseAlive(lease, now, pidAlive))
			users.add(ownerIdentity(lease.owner));
	}
	return users.size;
}

/**
 * The inputs with a finite budget: the host's own `hostBudget`, which `readCapacityBasis` already gives. An
 * unlimited budget handed in anyway (JSON would turn `Infinity` into null and the relay would refuse the frame)
 * is replaced by it whole, so the reported budget, `blocked` and the unit cap stay what `warden capacity` shows.
 */
function withFiniteBudget(capacity: CapacityInputs): CapacityInputs {
	const { budget, host, config } = capacity.basis;
	if (Number.isFinite(budget.memMb) && Number.isFinite(budget.cpu)) return capacity;
	return { ...capacity, basis: { ...capacity.basis, budget: hostBudget(host, config) } };
}

/** The `stat` frame: the `warden capacity --json` and `warden queue --json` figures as counts and enums only. */
export function buildStat(input: StatInput): RelayStat {
	const capacity = withFiniteBudget(input.capacity);
	const figures = capacityFigures(capacity);
	const host = hostReport(capacity.basis.host);
	const budget = budgetReport(capacity.basis.budget);
	const used = usageTotalReport(figures.used);
	const queue = queueSummary(input.queue);
	return {
		t: "stat",
		enforced: capacity.enforced,
		host: { totalMemGb: host.totalMemGb, perfCores: host.perfCores, effCores: host.effCores },
		budget: { memMb: budget.memMb, cpu: budget.cpu, maxUnits: budget.maxUnits },
		usage: {
			memMb: used.memMb,
			units: used.units,
			ios: { booted: figures.usage.ios.booted },
			android: { booted: figures.usage.android.booted },
		},
		pressure: capacity.pressure,
		blocked: { ios: figures.blocked.ios, android: figures.blocked.android },
		queue: { depth: queue.depth, byReason: { ...queue.byReason } },
		measured: { memUsedPct: clampPct(input.measured.memUsedPct), cpuUsedPct: clampPct(input.measured.cpuUsedPct) },
		activeOwners: activeOwners(input.leases, input.now, input.pidAlive),
	};
}

/** Gather a `StatInput` the way `warden capacity` and `warden queue` read theirs. */
export async function readStatInput(
	ctx: CommandContext,
	owner: Owner,
	measured: MeasuredUsage,
	pidAlive: PidAlive
): Promise<StatInput> {
	const capacity = await readCapacityInputs(ctx, owner);
	const store = ctx.store();
	return { capacity, queue: store.listQueue(), leases: store.listLeases(), now: ctx.now(), pidAlive, measured };
}

/**
 * Milliseconds until the next `stat`: `STAT_INTERVAL_MS` ± `STAT_JITTER`, so hosts do not report in step.
 * `random` is `Math.random`-like; a value outside [0, 1) is clamped into it.
 */
export function nextStatDelayMs(random: () => number): number {
	const r = random();
	const unit = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0.5;
	return Math.round(STAT_INTERVAL_MS * (1 + (2 * unit - 1) * STAT_JITTER));
}
