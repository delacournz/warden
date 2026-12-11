import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { note, reportError, warn } from "../output";
import type { IceMode } from "../stream/ice";
import type { ViewLiveDeps } from "../viewer/view-live";

type ViewOpts = {
	watch?: true;
	json?: true;
	browser?: true;
	keep?: true;
	shutdown?: boolean;
	ice?: string;
	iceServers?: string;
};

export type ViewDeps = {
	live?: ViewLiveDeps;
	/** `stream.ice` of the nearest `warden.config.ts` */
	config?: (ctx: CommandContext) => Promise<IceMode | undefined>;
	/** the screenshot page (default `hosts/view-run.ts` `viewHost`) */
	page?: typeof import("../hosts/view-run").viewHost;
	/** releases a closed view's host lease (default `hosts/view-run.ts` `releaseViewedLease`) */
	release?: typeof import("../hosts/view-run").releaseViewedLease;
};

async function defaultConfig(ctx: CommandContext): Promise<IceMode | undefined> {
	const { findWardenConfig } = await import("@delacour/warden-core/builds/config");
	const found = findWardenConfig(ctx.cwd, undefined, ctx.env);
	return found.success ? found.data?.config.stream?.ice : undefined;
}

function noLeaseMessage(arg: string | undefined, hint: string | undefined): string {
	if (hint !== undefined) return hint;
	return arg === undefined
		? "no device lease to view: claim one with warden claim ios|android (--host <name> for a host's device)"
		: `${arg} is not a device lease (see warden ls)`;
}

/**
 * A leased device (local, or a host's) in the desktop viewer, live over WebRTC (`viewer/view-live.ts`). No viewer for
 * this OS, or no direct path within 5 s, falls back to the screenshot page in a browser tab (`hosts/view-run.ts`), as
 * does `--browser`. Holds until the window closes, Ctrl-C, or the lease ends (exit 11). Closing it releases the
 * caller's own host lease, here and on the host, unless `--keep`; a lease on this Mac is kept.
 */
async function view(ctx: CommandContext, deps: ViewDeps, arg: string | undefined, opts: ViewOpts): Promise<number> {
	const { hostLeaseHint, isHostLease, pickViewLease, releasesOnClose, releaseViewedLease, viewHost } = await import(
		"../hosts/view-run"
	);
	const lease = pickViewLease(ctx, arg);
	if (lease === undefined) {
		reportError(ctx, "view", noLeaseMessage(arg, arg === undefined ? hostLeaseHint(ctx) : undefined));
		return 1;
	}
	const { resolveIce } = await import("../stream/ice");
	const config = await (deps.config ?? defaultConfig)(ctx).catch(() => undefined);
	const ice = resolveIce({
		...(opts.ice !== undefined ? { flag: opts.ice } : {}),
		...(opts.iceServers !== undefined ? { servers: opts.iceServers } : {}),
		env: ctx.env,
		...(config !== undefined ? { config } : {}),
	});
	if (!ice.success) {
		reportError(ctx, "view", ice.error.message);
		return 1;
	}
	const stop = new AbortController();
	const onSignal = () => stop.abort();
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	const page = deps.page ?? viewHost;
	const watch = opts.watch === true;
	const json = opts.json === true;
	const releaseOnClose = releasesOnClose(ctx, lease, opts.keep === true);
	// `--no-shutdown` keeps the host's device running for a quick re-claim; the host decides which it may shut down
	const shutdownOnClose = releaseOnClose && opts.shutdown !== false;
	// set when the view ended without the user closing it (another view took the device): nothing to release
	let kept = false;
	const shown = async (): Promise<number> => {
		if (opts.browser)
			return await page(ctx, lease, { watch, json, releaseOnClose, shutdownOnClose }, { signal: stop.signal });
		const { triedPaths, viewLive } = await import("../viewer/view-live");
		const live = await viewLive(
			ctx,
			lease,
			{ watch, json, ice: ice.data, signal: stop.signal, releaseOnClose, shutdownOnClose },
			deps.live
		);
		if (live.kind === "done") {
			kept = live.kept === true;
			return live.code;
		}
		if (stop.signal.aborted) return 0;
		warn(ctx, `${live.reason} (tried: ${triedPaths(ice.data)}); showing screenshots instead`);
		return await page(
			ctx,
			lease,
			{ watch, json, reason: live.reason, releaseOnClose, shutdownOnClose },
			{ signal: stop.signal }
		);
	};
	try {
		const code = await shown();
		// 0 = the window closed or Ctrl-C (11 = the lease already ended; anything else is a failure to show it)
		if (code === 0 && !kept && releaseOnClose && isHostLease(lease)) {
			note(ctx, await (deps.release ?? releaseViewedLease)(ctx, lease, { shutdown: shutdownOnClose }));
		}
		return code;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

export function createViewCommand(deps: ViewDeps = {}) {
	return defineCommand({
		name: "view",
		group: "Devices",
		summary: "watch and drive a leased device live in the desktop viewer",
		register: (cmd, ctx, done) => {
			cmd
				.argument("[leaseId]", "device lease, local or a host's (default: your only one)")
				.option("--watch", "read-only: no taps, swipes or typing")
				.option("--browser", "the screenshot page in a browser tab instead of the live viewer")
				.option("--keep", "keep a host lease when the view closes (default: release it, here and on the host)")
				.option(
					"--no-shutdown",
					"on close, release the host lease but leave its device running (default: shut down one warden created or the claim booted)"
				)
				.option("--ice <mode>", "auto (LAN, tailnet + Cloudflare STUN) | lan (no external call)")
				.option("--ice-servers <json>", "BYO iceServers (TURN); prefer WARDEN_STREAM_ICE_SERVERS")
				.option("--json", "machine-readable output")
				.action(async (arg, opts) => done(await view(ctx, deps, arg, opts)));
		},
	});
}

export const viewCommand = createViewCommand();
