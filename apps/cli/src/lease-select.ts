import type { Command as Commander, OptionValues } from "@commander-js/extra-typings";
import { isElsewhere, type Lease } from "@delacour/warden-core/types";
import { resolveOwner, sessionOwner } from "./claim-flags";
import type { CommandContext } from "./context";

/** `<leaseId…> | --udid X | --mine [--label L] | --session S` — shared by release + heartbeat. */
export type LeaseSelector = { ids: string[]; udids: string[]; mine: boolean; session?: string; label?: string };

/** Selector options shared by `release` + `heartbeat`; the `[leaseIds...]` argument is the caller's. */
export function withSelectOptions<Args extends unknown[], Opts extends OptionValues, Globals extends OptionValues>(
	cmd: Commander<Args, Opts, Globals>
) {
	return cmd
		.option("--udid <udid...>", "select leases of these device udids / serials (repeatable)")
		.option("--mine", "select every lease held by this owner")
		.option("--label <label>", "with --mine: only leases whose label equals this")
		.option("--session <id>", "select every lease held by this agent session");
}

/** Values `withSelectOptions` parses to. */
export type SelectOptionValues = { udid?: string[]; mine?: boolean; session?: string; label?: string };

export const NOTHING_SELECTED = "nothing selected — pass <leaseId…>, --udid, --mine or --session";

export type Selection = { leases: Lease[]; unknown: string[] };

export function isEmptySelector(selector: LeaseSelector): boolean {
	return selector.ids.length === 0 && selector.udids.length === 0 && !selector.mine && selector.session === undefined;
}

function byIds(ctx: CommandContext, ids: string[], unknown: string[]): Lease[] {
	const store = ctx.store();
	return ids.flatMap((id) => {
		const lease = store.getLease(id);
		if (!lease) unknown.push(id);
		return lease ? [lease] : [];
	});
}

/**
 * The leases of each device id. A device here wins over one elsewhere (another host's, or a hosted one), and an id two
 * far sides use selects neither: an Android serial (`emulator-5554`) names a different device on every machine.
 */
function byUdids(ctx: CommandContext, udids: string[], unknown: string[]): Lease[] {
	if (udids.length === 0) return [];
	const all = ctx.store().listLeases();
	return udids.flatMap((udid) => {
		const here = all.filter((l) => l.resource.kind === "device" && l.resource.id === udid);
		const elsewhere = all.filter((l) => isElsewhere(l.resource) && l.resource.id === udid);
		const hits = here.length === 0 && elsewhere.length === 1 ? elsewhere : here;
		if (hits.length === 0) unknown.push(udid);
		return hits;
	});
}

/** Resolve a selector to leases (deduplicated). Unknown ids / udids are reported, not fatal. */
export function selectLeases(ctx: CommandContext, selector: LeaseSelector): Selection {
	const store = ctx.store();
	const unknown: string[] = [];
	const leases = [
		...byIds(ctx, selector.ids, unknown),
		...byUdids(ctx, selector.udids, unknown),
		...(selector.mine
			? store
					.listLeasesByOwner(resolveOwner(ctx))
					.filter((l) => selector.label === undefined || l.label === selector.label)
			: []),
		...(selector.session !== undefined ? store.listLeasesByOwner(sessionOwner(selector.session)) : []),
	];
	return { leases: [...new Map(leases.map((l) => [l.id, l])).values()], unknown };
}

/** Lease-id arguments + `withSelectOptions` values → selector. */
export function selectorFrom(ids: readonly string[], values: SelectOptionValues): LeaseSelector {
	return {
		ids: [...ids],
		udids: values.udid ?? [],
		mine: values.mine === true,
		...(values.session !== undefined ? { session: values.session } : {}),
		...(values.label !== undefined ? { label: values.label } : {}),
	};
}
