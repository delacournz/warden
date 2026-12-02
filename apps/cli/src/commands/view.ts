import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { reportError, warn } from "../output";
import type { IceMode } from "../stream/ice";
import type { ViewLiveDeps } from "../viewer/view-live";

type ViewOpts = { watch?: true; json?: true; browser?: true; ice?: string; iceServers?: string };

export type ViewDeps = {
	live?: ViewLiveDeps;
	/** `stream.ice` of the nearest `warden.config.ts` */
	config?: (ctx: CommandContext) => Promise<IceMode | undefined>;
	/** the screenshot page (default `hosts/view-run.ts` `viewHost`) */
	page?: typeof import("../hosts/view-run").viewHost;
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
 * does `--browser`. Holds until the window closes, Ctrl-C, or the lease ends (exit 11); the lease is kept.
 */
async function view(ctx: CommandContext, deps: ViewDeps, arg: string | undefined, opts: ViewOpts): Promise<number> {
	const { hostLeaseHint, pickViewLease, viewHost } = await import("../hosts/view-run");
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
	try {
		if (opts.browser) return await page(ctx, lease, { watch, json }, { signal: stop.signal });
		const { triedPaths, viewLive } = await import("../viewer/view-live");
		const live = await viewLive(ctx, lease, { watch, json, ice: ice.data, signal: stop.signal }, deps.live);
		if (live.kind === "done") return live.code;
		if (stop.signal.aborted) return 0;
		warn(ctx, `${live.reason} (tried: ${triedPaths(ice.data)}); showing screenshots instead`);
		return await page(ctx, lease, { watch, json, reason: live.reason }, { signal: stop.signal });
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
				.option("--ice <mode>", "auto (LAN, tailnet + Cloudflare STUN) | lan (no external call)")
				.option("--ice-servers <json>", "BYO iceServers (TURN); prefer WARDEN_STREAM_ICE_SERVERS")
				.option("--json", "machine-readable output")
				.action(async (arg, opts) => done(await view(ctx, deps, arg, opts)));
		},
	});
}

export const viewCommand = createViewCommand();
