import { getHost } from "@delacour/warden-core/hosts/registry";
import type { Lease } from "@delacour/warden-core/types";
import { ok, type Result } from "@delacour/warden-types/result";
import { resolveOwner } from "../claim-flags";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import type { LocalLease, ViewLease } from "../hosts/view-run";
import { emitLine, note, reportError, warn } from "../output";
import type { ViewerScope } from "../remote/api.types";
import type { IceError, IceMode, ResolvedIce } from "../stream/ice";
import type { CloseChoice } from "../viewer/launch";
import type { ViewLiveDeps } from "../viewer/view-live";

type ViewOpts = {
	watch?: true;
	detach?: true;
	json?: true;
	browser?: true;
	keep?: true;
	release?: true;
	shutdown?: boolean;
	ice?: string;
	iceServers?: string;
};

export type AttachOptions = { scope: ViewerScope; detach: boolean; json: boolean; report: boolean };

export type ViewDeps = {
	live?: ViewLiveDeps;
	/** `stream.ice` of the nearest `warden.config.ts` */
	config?: (ctx: CommandContext) => Promise<IceMode | undefined>;
	/** the screenshot page (default `hosts/view-run.ts` `viewHost`) */
	page?: typeof import("../hosts/view-run").viewHost;
	/** releases a closed view's host lease (default `hosts/view-run.ts` `releaseViewedLease`) */
	release?: typeof import("../hosts/view-run").releaseViewedLease;
};

/** Stop the hosted device behind `lease` and drop the lease: the window's Shut down choice, or Ctrl+C. */
async function endRemoteLease(ctx: CommandContext, lease: Lease): Promise<Ended> {
	const [{ stopRemoteLeases }, { releaseDevices }] = await Promise.all([
		import("../remote/claim"),
		import("../device-lease"),
	]);
	const remote = await stopRemoteLeases(ctx, [lease]);
	await releaseDevices(ctx, [lease.id]);
	return { remoteStopped: remote.stopped, notes: remote.notes };
}

type Ended = { remoteStopped: string[]; notes: string[] };

/** The `warden view` summary line / JSON once the viewer has returned. */
function reportViewer(
	ctx: CommandContext,
	lease: Lease,
	opts: AttachOptions,
	r: { exitCode: number; pid: number; detached: boolean; ended: Ended | undefined }
): void {
	const remoteId = lease.resource.kind === "remote-device" ? lease.resource.id : lease.id;
	const closed = r.ended
		? `viewer closed; stopped remote ${remoteId} and released ${lease.id}`
		: `viewer closed (exit ${r.exitCode}); ${remoteId} keeps running (lease ${lease.id}, TTL applies)`;
	const text = r.detached
		? `viewer opened on ${remoteId} (pid ${r.pid}); it closes with its token, ~30 min, and the lease TTL applies`
		: closed;
	emitLine(
		ctx,
		opts.json,
		{
			leaseId: lease.id,
			remoteId,
			scope: opts.scope,
			detached: r.detached,
			exitCode: r.exitCode,
			...(r.detached ? { pid: r.pid } : {}),
			...(r.ended ? { released: true, remoteStopped: r.ended.remoteStopped } : {}),
		},
		r.exitCode === 0 ? ctx.ui.color.green(text) : ctx.ui.color.yellow(text)
	);
}

/**
 * Open the viewer on a hosted device's `lease` and stay attached until the window closes; with `detach` it returns as
 * soon as the viewer has its token. Ctrl+C, or Shut down in the window's close prompt, stops the hosted device and
 * releases the lease; Keep running leaves both (the lease TTL applies). Returns the command's exit code: the viewer's.
 */
export async function attachViewer(
	ctx: CommandContext,
	scope: string,
	lease: Lease,
	opts: AttachOptions
): Promise<number> {
	const { ensureViewer } = await import("../viewer/ensure");
	const binary = await ensureViewer(ctx, ctx.fetch ? { fetch: ctx.fetch } : {});
	if (!binary.success) {
		reportError(ctx, scope, binary.error);
		return 1;
	}
	const { openViewer } = await import("../remote/viewer");
	const abort = new AbortController();
	const onSigint = () => abort.abort();
	process.once("SIGINT", onSigint);
	const outcome = await openViewer(ctx, {
		binary: binary.data.path,
		lease,
		scope: opts.scope,
		detach: opts.detach,
		signal: abort.signal,
	});
	process.off("SIGINT", onSigint);
	if (!outcome.success) {
		reportError(ctx, scope, outcome.error);
		return 1;
	}
	const { exitCode, events, pid, detached } = outcome.data;
	const failure = events.filter((e) => e.event === "error").at(-1);
	if (failure) reportError(ctx, scope, `viewer: ${failure.message}`);
	const release = !detached && (abort.signal.aborted || outcome.data.release);
	const ended = release ? await endRemoteLease(ctx, lease) : undefined;
	for (const n of ended?.notes ?? []) warn(ctx, n);
	if (!opts.report) {
		if (ended && !opts.json)
			note(ctx, `released ${lease.id}; stopped remote ${ended.remoteStopped.join(" ") || "(none)"}`);
		return exitCode;
	}
	reportViewer(ctx, lease, opts, { exitCode, pid, detached, ended });
	return exitCode;
}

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

/** The caller's own hosted device leases (`claim --remote`): a bare `warden view` is about those. */
function ownRemoteLeases(ctx: CommandContext): boolean {
	return ctx
		.store()
		.listLeasesByOwner(resolveOwner(ctx))
		.some((l) => l.resource.kind === "remote-device");
}

/** `arg` names a hosted device: a remote-device lease id or a hosted device id. */
function namesRemote(ctx: CommandContext, arg: string): boolean {
	const store = ctx.store();
	const byId = store.getLease(arg);
	if (byId) return byId.resource.kind === "remote-device";
	return store.listLeases().some((l) => l.resource.kind === "remote-device" && l.resource.id === arg);
}

/** A hosted device (warden cloud) in the viewer's provider session; `--browser` / `--ice*` don't apply. */
async function viewRemote(ctx: CommandContext, arg: string | undefined, opts: ViewOpts): Promise<number> {
	const misfit = opts.browser ? "--browser" : opts.ice !== undefined ? "--ice" : opts.iceServers ? "--ice-servers" : "";
	if (misfit) {
		reportError(ctx, "view", `${misfit} is for local and host leases; a hosted device streams from warden cloud`);
		return 1;
	}
	const { pickRemoteLease } = await import("../remote/viewer");
	const lease = pickRemoteLease(ctx, arg);
	if (!lease.success) {
		reportError(ctx, "view", lease.error);
		return 1;
	}
	if (!opts.json && opts.detach) note(ctx, "detached: no heartbeats, so the lease TTL applies");
	return attachViewer(ctx, "view", lease.data, {
		scope: opts.watch ? "view" : "drive",
		detach: opts.detach === true,
		json: opts.json === true,
		report: true,
	});
}

/**
 * The live stream's ICE policy: flags, env and config (`stream/ice.ts`), then warden cloud's TURN servers for `turn`
 * or a logged-in `auto` (`remote/ice.ts`). `--browser` never streams, so it never asks warden cloud. A device on a
 * Tailscale-only runner (`tailnetOnly`) streams over the tailnet whatever is asked: no STUN, no TURN, no cloud call.
 */
async function streamIce(
	ctx: CommandContext,
	deps: ViewDeps,
	opts: ViewOpts,
	tailnetOnly: boolean
): Promise<Result<ResolvedIce, IceError>> {
	if (tailnetOnly) {
		if (opts.ice !== "turn") return ok({ mode: "lan", servers: [], tailnetOnly: true });
		const message = "--ice turn: this runner only streams over your tailnet, never through a TURN relay: drop --ice";
		return { success: false, error: { code: "USAGE", message } };
	}
	const { resolveIce } = await import("../stream/ice");
	const config = await (deps.config ?? defaultConfig)(ctx).catch(() => undefined);
	const resolved = resolveIce({
		...(opts.ice !== undefined ? { flag: opts.ice } : {}),
		...(opts.iceServers !== undefined ? { servers: opts.iceServers } : {}),
		env: ctx.env,
		...(config !== undefined ? { config } : {}),
		cloud: true,
	});
	if (!resolved.success || opts.browser) return resolved;
	const { withCloudIce } = await import("../remote/ice");
	return withCloudIce(ctx, resolved.data);
}

/** The failure's `tried:` list: `turn` tries the relay alone, a cloud-backed `auto` every path plus the relay. */
function triedFor(ice: ResolvedIce, triedPaths: (ice: ResolvedIce) => string): string {
	if (ice.mode === "turn") return ice.cloudTurn ? "warden cloud TURN relay only" : "TURN relay only";
	return ice.cloudTurn ? "LAN, tailnet, STUN and warden cloud TURN" : triedPaths(ice);
}

/**
 * Shut down, chosen when closing the window of a device on this Mac: what `warden release --shutdown` does. The device
 * goes down while its lease is still held, and an ephemeral sim is then deleted; one warden may not stop (already running when leased, a phone) is left
 * running and the note says why.
 */
async function shutDownLocal(ctx: CommandContext, lease: LocalLease): Promise<string> {
	const [{ shutdownReleasedDevices }, { releaseDevices }, { releaseAfter }, { DELETED_NOTE }] = await Promise.all([
		import("../device-shutdown"),
		import("../device-lease"),
		import("../perf/release-after"),
		import("../hosts/view-run"),
	]);
	const outcome = await shutdownReleasedDevices(ctx, [lease], resolveOwner(ctx));
	await releaseDevices(ctx, [lease.id], { after: releaseAfter(ctx, { helper: true }) });
	const deleted = outcome.deleted.length > 0 ? DELETED_NOTE : "";
	const down = outcome.shutdown.length > 0 ? [`shut down ${lease.resource.name}${deleted}`] : [];
	return [`released ${lease.id}`, ...down, ...outcome.notes].join("; ");
}

/** Shut down, chosen when closing the window: stop the device where it runs and end the lease. */
async function shutDownClosed(ctx: CommandContext, deps: ViewDeps, lease: ViewLease): Promise<string> {
	const { isHostLease, releaseViewedLease } = await import("../hosts/view-run");
	if (!isHostLease(lease)) return shutDownLocal(ctx, lease);
	return (deps.release ?? releaseViewedLease)(ctx, lease, { shutdown: true });
}

/** The view of a lease it releases ended with no answer: a host lease here and on the host, a local one here only. */
async function releaseClosed(
	ctx: CommandContext,
	deps: ViewDeps,
	lease: ViewLease,
	shutdown: boolean
): Promise<string> {
	const { isHostLease, releaseViewedLease } = await import("../hosts/view-run");
	if (isHostLease(lease)) return await (deps.release ?? releaseViewedLease)(ctx, lease, { shutdown });
	const [{ releaseDevices }, { releaseAfter }, { resolveReclaim }] = await Promise.all([
		import("../device-lease"),
		import("../perf/release-after"),
		import("@delacour/warden-core/reclaim"),
	]);
	// what `warden release` does without --shutdown: stop the device's perf session, apply WARDEN_RECLAIM
	await releaseDevices(ctx, [lease.id], { after: releaseAfter(ctx, { helper: false }) });
	const reclaim = resolveReclaim({ env: ctx.env });
	return reclaim === "none"
		? `released ${lease.id}; ${lease.resource.name} left running`
		: `released ${lease.id}; WARDEN_RECLAIM=${reclaim} applies to ${lease.resource.name}`;
}

/** The flags a suggested `--browser` command repeats, so the page is as read-only and releases no more than asked. */
function closeFlags(opts: ViewOpts): string {
	const given = [
		opts.watch ? "--watch" : undefined,
		opts.keep ? "--keep" : undefined,
		opts.release ? "--release" : undefined,
		opts.shutdown === false ? "--no-shutdown" : undefined,
	];
	return given.flatMap((flag) => (flag ? [` ${flag}`] : [])).join("");
}

/**
 * A leased device in the desktop viewer. Local and host leases stream live over WebRTC (`viewer/view-live.ts`); no
 * viewer for this OS, or no direct path within 5 s, is an error (exit 1, the lease is kept) that names `--browser`:
 * the screenshot page in a browser tab (`hosts/view-run.ts`) opens only when asked for. Holds until the window closes, Ctrl-C, or the lease ends (exit 11).
 * Closing the window asks, as it does for a hosted device: Keep running leaves the device and its lease, Shut down stops
 * the device and releases the lease. The flags decide only when nobody was asked (Ctrl-C, the screenshot page, a viewer
 * without the prompt): that releases the caller's own host lease, here and on the host, unless `--keep`; a lease on this
 * Mac is kept unless `--release` (what the Warden dashboard's "New session" passes).
 * A hosted device (`claim --remote`) opens the viewer's provider session instead (`attachViewer`).
 */
async function view(ctx: CommandContext, deps: ViewDeps, arg: string | undefined, opts: ViewOpts): Promise<number> {
	const { hostLeaseHint, isHostLease, pickViewLease, releasesOnClose, viewHost } = await import("../hosts/view-run");
	const remote = arg === undefined ? ownRemoteLeases(ctx) : namesRemote(ctx, arg);
	const lease = remote ? undefined : pickViewLease(ctx, arg);
	if (lease === undefined) {
		if (remote) return viewRemote(ctx, arg, opts);
		reportError(ctx, "view", noLeaseMessage(arg, arg === undefined ? hostLeaseHint(ctx) : undefined));
		return 1;
	}
	if (opts.detach) {
		reportError(ctx, "view", "--detach is for hosted devices; a local or host device is viewed while warden view runs");
		return 1;
	}
	const tailnetOnly = isHostLease(lease) && getHost(ctx.store(), lease.resource.host)?.relay?.network === "tailnet";
	const ice = await streamIce(ctx, deps, opts, tailnetOnly);
	if (!ice.success) {
		reportError(ctx, "view", ice.error.message);
		return 1;
	}
	const refreshIce = async () => {
		const again = await streamIce(ctx, deps, opts, tailnetOnly);
		return again.success ? again.data : ice.data;
	};
	const stop = new AbortController();
	const onSignal = () => stop.abort();
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	const page = deps.page ?? viewHost;
	const watch = opts.watch === true;
	const json = opts.json === true;
	const releaseOnClose = releasesOnClose(ctx, lease, opts.keep === true, opts.release === true);
	// `--no-shutdown` keeps the host's device running for a quick re-claim; the host decides which it may shut down.
	// A lease on this Mac (`--release`) is released as `warden release` would: running, unless WARDEN_RECLAIM says otherwise.
	const shutdownOnClose = releaseOnClose && isHostLease(lease) && opts.shutdown !== false;
	// the close prompt's answer, or `keep` when another view took the device; it wins over the flags
	let choice: CloseChoice | undefined;
	const shown = async (): Promise<number> => {
		if (opts.browser)
			return await page(ctx, lease, { watch, json, releaseOnClose, shutdownOnClose }, { signal: stop.signal });
		const { triedPaths, viewLive } = await import("../viewer/view-live");
		const live = await viewLive(
			ctx,
			lease,
			{ watch, json, ice: ice.data, refreshIce, signal: stop.signal, releaseOnClose, shutdownOnClose },
			deps.live
		);
		if (live.kind === "done") {
			choice = live.choice;
			return live.code;
		}
		if (stop.signal.aborted) return 0;
		const tried = live.noViewer ? "" : ` (tried: ${triedFor(ice.data, triedPaths)})`;
		const instead = `Screenshots in a browser instead: warden view ${lease.id} --browser${closeFlags(opts)}`;
		reportError(ctx, "view", `${live.reason}${tried}; lease ${lease.id} is kept. ${instead}`);
		return 1;
	};
	try {
		const code = await shown();
		// 0 = the window closed or Ctrl-C (11 = the lease already ended; anything else is a failure to show it)
		if (code !== 0 || choice === "keep") return code;
		if (choice === "shutdown") note(ctx, await shutDownClosed(ctx, deps, lease));
		else if (releaseOnClose) note(ctx, await releaseClosed(ctx, deps, lease, shutdownOnClose));
		return code;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

/** `warden view <leaseId>` for a lease just claimed (`claim --host … --view`): same viewer, same release on close. */
export function viewLease(ctx: CommandContext, leaseId: string, deps: ViewDeps = {}): Promise<number> {
	return view(ctx, deps, leaseId, {});
}

export function createViewCommand(deps: ViewDeps = {}) {
	return defineCommand({
		name: "view",
		group: "Devices",
		summary: "watch and drive a leased device live in the desktop viewer: local, a host's, or hosted",
		register: (cmd, ctx, done) => {
			cmd
				.argument(
					"[leaseId|remoteId]",
					"device lease (local, a host's or hosted) or hosted device id (default: your only one)"
				)
				.option("--watch", "read-only: no taps, swipes or typing")
				.option("--browser", "the screenshot page in a browser tab instead of the live viewer")
				.option(
					"--keep",
					"on Ctrl-C, keep a host lease (default: release it, here and on the host); closing the window asks"
				)
				.option("--release", "on Ctrl-C, also release a lease on this Mac (default: kept); closing the window asks")
				.option(
					"--no-shutdown",
					"on Ctrl-C, release the host lease but leave its device running (default: shut down one warden created or the claim booted)"
				)
				.option(
					"--ice <mode>",
					"auto (LAN, tailnet + Cloudflare STUN, + warden cloud TURN when logged in) | lan (no external call) | turn (relay only, warden cloud TURN; needs warden login)"
				)
				.option("--ice-servers <json>", "BYO iceServers (TURN); prefer WARDEN_STREAM_ICE_SERVERS")
				.option("--detach", "hosted device: leave the window open and return (one 30 min token; the lease TTL applies)")
				.option("--json", "machine-readable output")
				.action(async (arg, opts) => done(await view(ctx, deps, arg, opts)));
		},
	});
}

export const viewCommand = createViewCommand();
