import {
	applyLeaseFixes,
	describeFinding,
	diagnoseLeases,
	findingFixable,
	findingSeverity,
	type LeaseFinding,
} from "@delacour/warden-core/lease-doctor";
import { type PidAlive, processAlive } from "@delacour/warden-core/liveness";
import { type OwnerView, ownerKeyFor, ownerViewOf, seesOwner } from "@delacour/warden-core/owner-view";
import { type MarkerFs, realMarkerFs } from "@delacour/warden-core/ownership";
import type { InventoryDevice, Owner, Platform } from "@delacour/warden-core/types";
import type { AsyncResult } from "@delacour/warden-types/result";
import { resolveOwner } from "../claim-flags";
import type { CommandContext } from "../context";
import { type DoctorGroup, type DoctorRow, emitDoctor, whileChecking } from "../doctor-report";
import { plural } from "../output";
import { providerFor } from "../providers";

/** Outside world for `warden doctor --leases`, injectable for tests. */
export type LeaseDoctorDeps = {
	/** the provider's inventory for a platform (an error skips that platform's checks) */
	inventory: (platform: Platform, ctx: CommandContext) => AsyncResult<InventoryDevice[]>;
	pidAlive: PidAlive;
	markerFs: MarkerFs;
};

export const realLeaseDoctorDeps = (): LeaseDoctorDeps => ({
	inventory: (platform, ctx) => providerFor(platform, ctx, resolveOwner(ctx)).inventory(),
	pidAlive: processAlive,
	markerFs: realMarkerFs,
});

const PLATFORMS: readonly Platform[] = ["ios", "android"];

type Row = LeaseFinding & { severity: "drift" | "info"; fixable: boolean; message: string; fixed: boolean };

/**
 * A finding as `view` sees it: run through `__host-serve`, another owner's key is hashed and another owner's queue
 * row loses its pid, as in `queue` (the host admin sees both raw). `queueOwners` are the queue rows' owners, read
 * before `--fix` deletes any; a row whose owner is unknown is treated as another owner's.
 */
function viewFinding(f: LeaseFinding, view: OwnerView, queueOwners: ReadonlyMap<string, Owner>): LeaseFinding {
	if (f.kind === "stale_claim_key") return { ...f, ownerKey: ownerKeyFor(f.ownerKey, view) };
	if (f.kind !== "dead_queue_row" || view.kind === "local") return f;
	const owner = queueOwners.get(f.queueId);
	if (owner !== undefined && seesOwner(owner, view)) return f;
	const { pid: _pid, ...rest } = f;
	return rest;
}

/** Findings by kind, the name the docs explain them under. Piped, each line says for itself what `--fix` did or can do. */
function leaseGroups(rows: readonly Row[], skipped: readonly string[], rich: boolean): DoctorGroup[] {
	const view = (r: Row): DoctorRow => {
		const tail = r.fixed ? " (fixed)" : r.fixable && !rich ? " (fixable: --fix)" : "";
		return {
			status: r.fixed ? "ok" : r.severity === "drift" ? "fail" : "warn",
			detail: `${r.message}${tail}`,
		};
	};
	const kinds = [...new Set(rows.map((r) => r.kind))];
	return [
		...(rows.length === 0 ? [{ title: "Registry", rows: [{ status: "ok", detail: "no lease drift" } as const] }] : []),
		...kinds.map((kind) => ({ title: kind, rows: rows.filter((r) => r.kind === kind).map(view) })),
		{ title: "skipped", rows: skipped.map((detail) => ({ status: "warn", detail }) as const) },
	];
}

/** `7 findings · 7 fixable: warden doctor --leases --fix`, and the platforms whose inventory could not be read. */
function leaseClosing(rows: readonly Row[], fix: boolean, unread: readonly Platform[]): string {
	const fixed = rows.filter((r) => r.fixed).length;
	const fixable = rows.filter((r) => r.fixable && !r.fixed).length;
	return [
		plural(rows.length, "finding"),
		...(fix ? [`${fixed} fixed`] : []),
		...(fixable > 0 && !fix ? [`${fixable} fixable: warden doctor --leases --fix (deletes registry rows only)`] : []),
		...(unread.length > 0 ? [`${unread.join(" and ")} not checked`] : []),
	].join(" · ");
}

/**
 * `warden doctor --leases [--fix]`: drift between the registry and the machine (see `lease-doctor.ts`). Exit 0
 * when no drift is left, 1 when drift remains (info findings never fail the run). `--fix` deletes registry rows
 * only: it never shuts down, erases or deletes a device and never touches a leased or foreign one.
 */
export async function doctorLeases(
	ctx: CommandContext,
	deps: LeaseDoctorDeps,
	opts: { json: boolean; fix: boolean }
): Promise<number> {
	const store = ctx.store();
	const inventories: Partial<Record<Platform, InventoryDevice[]>> = {};
	const skipped: string[] = [];
	await whileChecking(ctx, opts.json, "checking leases…", (c) =>
		Promise.all(
			PLATFORMS.map(async (platform) => {
				const read = await deps.inventory(platform, c);
				if (read.success) inventories[platform] = read.data;
				else skipped.push(`${platform}: inventory unavailable (${read.error}) — its device checks were skipped`);
			})
		)
	);
	const now = ctx.now();
	const found = diagnoseLeases({
		store,
		now,
		pidAlive: deps.pidAlive,
		inventories,
		env: ctx.env,
		markerFs: deps.markerFs,
	});
	const queueOwners = new Map(store.listQueue().map((e) => [e.id, e.owner]));
	const outcome = opts.fix ? applyLeaseFixes(store, found, now, deps.pidAlive) : { fixed: [], unfixed: found };
	const fixedSet = new Set<LeaseFinding>(outcome.fixed);
	const view = ownerViewOf(ctx.env, ctx.store());
	const rows: Row[] = found.map((f) => {
		const shown = viewFinding(f, view, queueOwners);
		return {
			...shown,
			severity: findingSeverity(f),
			fixable: findingFixable(f),
			message: describeFinding(shown),
			fixed: fixedSet.has(f),
		};
	});
	const drift = rows.filter((r) => r.severity === "drift" && !r.fixed);
	const ok = drift.length === 0;
	emitDoctor(ctx, {
		json: opts.json,
		data: { ok, findings: rows, fixed: outcome.fixed.length, skipped },
		scope: "doctor --leases",
		groups: leaseGroups(rows, skipped, ctx.ui.rich),
		closing: leaseClosing(
			rows,
			opts.fix,
			PLATFORMS.filter((platform) => inventories[platform] === undefined)
		),
	});
	return ok ? 0 : 1;
}
