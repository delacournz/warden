import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { reportError } from "../output";

type ViewOpts = { watch?: true; json?: true };

/** A host's device: a browser tab on this Mac (`hosts/view-run.ts`), until Ctrl-C or the lease ends. */
async function view(ctx: CommandContext, arg: string | undefined, opts: ViewOpts): Promise<number> {
	const { hostLeaseHint, pickHostLease, viewHost } = await import("../hosts/view-run");
	const lease = pickHostLease(ctx, arg);
	if (lease === undefined) {
		const hint = arg === undefined ? hostLeaseHint(ctx) : undefined;
		reportError(
			ctx,
			"view",
			hint ??
				(arg === undefined
					? "no host lease to view: claim one with warden claim ios|android --host <name>"
					: `${arg} is not a host lease (see warden ls)`)
		);
		return 1;
	}
	const stop = new AbortController();
	const onSignal = () => stop.abort();
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		return await viewHost(
			ctx,
			lease,
			{ watch: opts.watch === true, json: opts.json === true },
			{ signal: stop.signal }
		);
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

export const viewCommand = defineCommand({
	name: "view",
	group: "Devices",
	summary: "watch and drive a warden host's device in a browser tab",
	register: (cmd, ctx, done) => {
		cmd
			.argument("[leaseId]", "host lease (default: your only one)")
			.option("--watch", "read-only: no taps, swipes or typing")
			.option("--json", "machine-readable output")
			.action(async (arg, opts) => done(await view(ctx, arg, opts)));
	},
});
