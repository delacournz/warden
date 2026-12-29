import { formatDuration } from "@delacour/warden-core/duration";
import { processAlive } from "@delacour/warden-core/liveness";
import {
	describeOwnerFor,
	type OwnerView,
	ownerLocationFor,
	ownerViewOf,
	seesOwner,
} from "@delacour/warden-core/owner-view";
import {
	effectivePriority,
	isDeviceWaitReason,
	priorityName,
	queueOrder,
	type WaitReason,
} from "@delacour/warden-core/queue";
import type { Platform } from "@delacour/warden-core/types";
import { capacityEnabled } from "../capacity-deps";
import { CAPACITY_OPT_IN_NOTE } from "../capacity-switch";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { emit, plural, table } from "../output";

export type QueueRow = {
	/** place in the boot queue; absent for a claim polling for a device (it holds no boot slot) */
	position?: number;
	/** why the claim waits (absent on a row an older binary wrote) */
	reason?: WaitReason;
	id: string;
	priority: string;
	effectivePriority: number;
	/** points earned by waiting (aging) */
	aged: number;
	ageMs: number;
	platform: Platform;
	profile: string;
	units: number;
	owner: string;
	where?: string;
	label?: string;
	pid?: number;
	/** the waiting process is gone; its row is reclaimed by the next claim */
	stale?: true;
};

export type QueueEntry = ReturnType<CommandContext["store"]> extends { listQueue(): (infer E)[] } ? E : never;

/** One queued claim as a row; `gated` (the boot-queue order) gives its position, a claim polling for a device has none. */
function queueRow(e: QueueEntry, gated: readonly QueueEntry[], now: number, view: OwnerView): QueueRow {
	const where = ownerLocationFor(e.owner, view);
	const pid = seesOwner(e.owner, view) ? e.pid : undefined;
	return {
		...(isDeviceWaitReason(e.reason) ? {} : { position: gated.indexOf(e) + 1 }),
		...(e.reason !== undefined ? { reason: e.reason } : {}),
		id: e.id,
		priority: priorityName(e.priority),
		effectivePriority: effectivePriority(e, now),
		aged: effectivePriority(e, now) - e.priority,
		ageMs: Math.max(0, now - e.enqueuedAt),
		platform: e.platform,
		profile: e.profile,
		units: e.units,
		owner: describeOwnerFor(e.owner, view),
		...(where !== undefined ? { where } : {}),
		...(e.label !== undefined ? { label: e.label } : {}),
		...(pid !== undefined ? { pid } : {}),
		...(pid !== undefined && !processAlive(pid) ? { stale: true as const } : {}),
	};
}

/** The PID column: empty, the pid, or the pid in yellow with `stale` once the process is gone. */
function pidCell(r: QueueRow, color: CommandContext["ui"]["color"]): string {
	if (r.pid === undefined) return "";
	return r.stale ? color.yellow(`${r.pid} stale`) : String(r.pid);
}

/** Every waiting claim as a row: the boot queue head first, then claims polling for a device. */
export function queueRows(entries: readonly QueueEntry[], now: number, view: OwnerView): QueueRow[] {
	const ordered = queueOrder(entries, now);
	const gated = ordered.filter((e) => !isDeviceWaitReason(e.reason));
	const waiting = ordered.filter((e) => isDeviceWaitReason(e.reason));
	return [...gated, ...waiting].map((e) => queueRow(e, gated, now, view));
}

/**
 * Counts only: `depth` = every waiting claim (`warden queue --json` `.queue.length`, stale and reason-less rows
 * included), `byReason` = claims per stored reason, a reason with none left out. So `depth` can exceed the sum.
 */
export function queueSummary(entries: readonly { reason?: WaitReason }[]): {
	depth: number;
	byReason: Partial<Record<WaitReason, number>>;
} {
	const byReason: Partial<Record<WaitReason, number>> = {};
	for (const { reason } of entries) if (reason !== undefined) byReason[reason] = (byReason[reason] ?? 0) + 1;
	return { depth: entries.length, byReason };
}

/** `warden queue`: claims waiting for host capacity, head first. */
function queue(ctx: CommandContext, json: boolean): number {
	const rows = queueRows(ctx.store().listQueue(), ctx.now(), ownerViewOf(ctx.env, ctx.store()));
	const { color } = ctx.ui;
	const enforced = capacityEnabled(ctx.env);
	const note = color.dim(
		enforced
			? "capacity limits enforced (WARDEN_CAPACITY=on)"
			: `capacity limits not enforced (${CAPACITY_OPT_IN_NOTE})`
	);
	const list =
		rows.length === 0
			? color.dim("queue empty")
			: table(
					ctx,
					["#", "PRIORITY", "REASON", "AGE", "PLATFORM", "PROFILE", "UNITS", "OWNER", "REPO/WORKTREE", "LABEL", "PID"],
					rows.map((r) => [
						r.position === undefined ? "-" : String(r.position),
						r.aged > 0 ? `${r.priority} +${r.aged}` : r.priority,
						r.reason ?? "",
						formatDuration(r.ageMs),
						r.platform,
						r.profile,
						String(r.units),
						r.owner,
						r.where ?? "",
						r.label ?? "",
						pidCell(r, color),
					])
				);
	const text = `${list}\n${note}`;
	emit(ctx, json, { queue: rows, enforced }, text, { scope: "queue", detail: plural(rows.length, "waiting claim") });
	return 0;
}

export const queueCommand = defineCommand({
	name: "queue",
	group: "Lease",
	summary: "claims waiting for a free device or a runner's limits, head first (position, priority, reason, age, owner)",
	register: (cmd, ctx, done) => {
		cmd.option("--json", "machine-readable output").action((opts) => done(queue(ctx, opts.json === true)));
	},
});
