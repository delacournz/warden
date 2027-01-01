import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import {
	isEmptySelector,
	NOTHING_SELECTED,
	type SelectOptionValues,
	selectLeases,
	selectorFrom,
	withSelectOptions,
} from "../lease-select";
import { emit, reportError, warn } from "../output";

type HeartbeatOpts = SelectOptionValues & { json?: true };

async function heartbeat(ctx: CommandContext, leaseIds: string[], opts: HeartbeatOpts): Promise<number> {
	const { color } = ctx.ui;
	const selector = selectorFrom(leaseIds, opts);
	if (isEmptySelector(selector)) {
		reportError(ctx, "heartbeat", NOTHING_SELECTED);
		return 1;
	}
	const selected = selectLeases(ctx, selector);
	const leases = selected.leases.filter((l) => !l.endedByReboot);
	// gone for the holder as much as a released one: a laptop's keepalive reads `unknown` and drops its side
	const ended = selected.leases.filter((l) => l.endedByReboot).map((l) => l.id);
	const unknown = [...selected.unknown, ...ended];
	const ids = leases.map((l) => l.id);
	ctx.store().heartbeat(ids, ctx.now());
	if (leases.some((l) => l.resource.kind === "remote-device")) {
		const { heartbeatRemoteLeases } = await import("../remote/claim");
		for (const n of await heartbeatRemoteLeases(ctx, leases)) warn(ctx, n);
	}
	if (leases.some((l) => l.resource.kind === "host-device")) {
		const { heartbeatHostLeases } = await import("../hosts/claim");
		const beat = await heartbeatHostLeases(ctx, leases);
		for (const n of beat.notes) warn(ctx, n);
		for (const l of beat.gone) warn(ctx, `${l.id}: ${l.resource.host} no longer holds ${l.resource.remoteLeaseId}`);
	}
	for (const u of selected.unknown) reportError(ctx, "heartbeat", `no lease for ${u}`);
	for (const id of ended) reportError(ctx, "heartbeat", `${id} ended when this machine restarted: claim again`);
	emit(
		ctx,
		opts.json === true,
		{ heartbeat: ids, unknown },
		ids.length > 0 ? color.green(`heartbeat ${ids.join(" ")}`) : color.yellow("no leases")
	);
	return unknown.length > 0 ? 1 : 0;
}

export const heartbeatCommand = defineCommand({
	name: "heartbeat",
	group: "Lease",
	summary: "refresh lease heartbeats so they don't go stale",
	register: (cmd, ctx, done) => {
		withSelectOptions(cmd.argument("[leaseIds...]", "lease ids to refresh"))
			.option("--json", "machine-readable output")
			.action(async (ids, opts) => done(await heartbeat(ctx, ids, opts)));
	},
});
