import { hostBudget } from "@delacour/warden-core/capacity";
import { isLeaseAlive, type PidAlive } from "@delacour/warden-core/liveness";
import type { WaitReason } from "@delacour/warden-core/queue";
import type { Lease, Owner, Resource } from "@delacour/warden-core/types";
import { type AsyncResult, err, ok } from "@delacour/warden-types/result";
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
import { relayDeviceCount } from "./policy";
import { type RelayStat, STAT_INTERVAL_MS, STAT_JITTER } from "./relay-protocol";
import { statDevices } from "./stat-devices";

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

/** The `stat` frame: the `warden capacity --json` and `warden queue --json` figures as counts, enums and hardware models only. */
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
		memberDevices: relayDeviceCount(input.leases, input.now, input.pidAlive),
		devices: statDevices(input.capacity.devices, input.leases, input.now, input.pidAlive),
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
 * One `stat` from the host as it is now, or why there is none. A device listing that ran out of time is an error:
 * its devices are unknown, and a `stat` built without them would report a busy host as one with nothing booted.
 * A platform with no toolchain is not an error, it has no devices.
 */
export async function readStat(
	ctx: CommandContext,
	owner: Owner,
	measured: MeasuredUsage,
	pidAlive: PidAlive
): AsyncResult<RelayStat> {
	const input = await readStatInput(ctx, owner, measured, pidAlive);
	const { unanswered } = input.capacity;
	if (unanswered.length > 0) return err(`the ${unanswered.join(" and ")} device listing got no answer in time`);
	return ok(buildStat(input));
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

/** How long one beat waits for fresh figures before it repeats the last ones. */
export const STAT_READ_WAIT_MS = 5_000;

/** Figures older than this are never repeated: the beat waits for the read, as if there were none yet. */
export const STAT_REPEAT_MAX_AGE_MS = 5 * 60_000;

export type SteadyStatOptions = {
	now: () => number;
	/** runs `fn` after `ms`; returns its cancel (default `setTimeout`) */
	schedule?: (fn: () => void, ms: number) => () => void;
	log?: (line: string) => void;
	waitMs?: number;
	maxAgeMs?: number;
};

/** What one beat sends. `fresh` is false for the last figures sent again. */
export type StatReading = { stat: RelayStat; fresh: boolean };

/**
 * A `stat` source that answers in time whatever its read does. The relay takes a runner offline after
 * `STAT_MISSED_OFFLINE` beats without a `stat`, which ends every channel on it, and the read lists devices: slow for
 * most of a minute while CoreSimulator boots a first simulator on a cold Mac. So a beat waits `waitMs` for fresh
 * figures, then repeats the last ones; the read goes on (one at a time) and its figures are the next ones sent.
 * A read that fails (a listing with no answer, see {@link readStat}) repeats them too.
 * No figures yet, or only ones older than `maxAgeMs`: the beat waits for the read, and a failed read rejects.
 */
export function steadyStat(read: () => Promise<RelayStat>, o: SteadyStatOptions): () => Promise<StatReading> {
	const waitMs = o.waitMs ?? STAT_READ_WAIT_MS;
	const maxAgeMs = o.maxAgeMs ?? STAT_REPEAT_MAX_AGE_MS;
	const schedule =
		o.schedule ??
		((fn, ms) => {
			const timer = setTimeout(fn, ms);
			return () => clearTimeout(timer);
		});
	let last: { stat: RelayStat; at: number } | undefined;
	let running: Promise<RelayStat> | undefined;

	const start = (): Promise<RelayStat> => {
		const mine = read().then((stat) => {
			last = { stat, at: o.now() };
			return stat;
		});
		const clear = () => {
			if (running === mine) running = undefined;
		};
		mine.then(clear, clear);
		return mine;
	};

	return () => {
		running ??= start();
		const current = running;
		const kept = last;
		if (kept === undefined || o.now() - kept.at > maxAgeMs) return current.then((stat) => ({ stat, fresh: true }));
		return new Promise<StatReading>((resolve) => {
			let answered = false;
			const repeat = (why: string) => {
				if (answered) return;
				answered = true;
				o.log?.(`stat: ${why}; sent the last figures again`);
				resolve({ stat: kept.stat, fresh: false });
			};
			const cancel = schedule(() => repeat(`the figures took over ${Math.round(waitMs / 1000)}s to read`), waitMs);
			current.then(
				(stat) => {
					cancel();
					if (answered) return;
					answered = true;
					resolve({ stat, fresh: true });
				},
				(e: unknown) => {
					cancel();
					repeat(`the figures could not be read (${e instanceof Error ? e.message : String(e)})`);
				}
			);
		});
	};
}
