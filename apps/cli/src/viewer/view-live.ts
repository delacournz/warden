import { wardenHome } from "@delacour/warden-core/store";
import type { AsyncResult } from "@delacour/warden-types/result";
import { VIEW_LEASE_ENV } from "../commands/driver-serve";
import type { CommandContext } from "../context";
import { lookupHost, wardenArgv } from "../hosts/remote";
import { sshArgv } from "../hosts/ssh";
import { closeHint, isHostLease, leaseAliveBeat, type ViewLease } from "../hosts/view-run";
import { emitLine, note, reportError } from "../output";
import { selfCommand } from "../self-command";
import { type IceServer, iceServersFor, type ResolvedIce } from "../stream/ice";
import { ensureViewer, type ViewerBinary } from "./ensure";
import type { CloseChoice } from "./launch";
import {
	FIRST_CONNECT_TIMEOUT_MS,
	type Phases,
	runWardenSession,
	type WardenSessionInput,
	type WardenSessionResult,
} from "./warden-session";

export type ViewLiveOptions = {
	watch: boolean;
	json: boolean;
	ice: ResolvedIce;
	signal?: AbortSignal;
	/** closing releases the lease (`releasesOnClose`): the hints say so, and the caller releases it */
	releaseOnClose?: boolean;
	/** that release also shuts the device down on the host: the hints say so */
	shutdownOnClose?: boolean;
};

export type ViewLiveDeps = {
	ensure?: (ctx: CommandContext) => AsyncResult<ViewerBinary>;
	/** the argv prefix that runs this warden (default `selfCommand()`) */
	self?: () => string[];
	run?: (ctx: CommandContext, input: WardenSessionInput) => Promise<WardenSessionResult>;
	tickMs?: number;
	connectTimeoutMs?: number;
};

/**
 * `done`: the view ended with `code`; `choice` = what the user answered when closing the window, or `keep` when another
 * view took the device over (never release on it). `fallback`: the stream never connected or sent no video; show the page and say `reason`
 * (`code`: the stream's own error code).
 */
export type LiveOutcome =
	| { kind: "done"; code: number; choice?: CloseChoice }
	| { kind: "fallback"; reason: string; code?: string };

/** What the ICE policy tried, for the fallback message. */
export function triedPaths(ice: ResolvedIce): string {
	if (ice.tailnetOnly) return "your tailnet only";
	if (ice.mode === "lan") return "LAN and tailnet only, --ice lan";
	return ice.servers.length > 0 ? "LAN, tailnet, STUN and your TURN servers" : "LAN, tailnet and Cloudflare STUN";
}

/** `__device-stream`'s argv: in this warden for a local lease, the host's warden over ssh for a host lease. */
function streamArgv(
	ctx: CommandContext,
	lease: ViewLease,
	args: string[],
	self: () => string[]
): { success: true; data: string[] } | { success: false; error: string } {
	if (!isHostLease(lease)) return { success: true, data: [...self(), "__device-stream", "--lease", lease.id, ...args] };
	const host = lookupHost(ctx, lease.resource.host);
	if (!host.success) return host;
	const remote = wardenArgv(host.data, ["__device-stream", "--lease", lease.resource.remoteLeaseId, ...args]);
	return { success: true, data: sshArgv(host.data, remote, { home: wardenHome(ctx.env), control: false }) };
}

const seconds = (ms: number | undefined) => (ms === undefined ? "?" : (ms / 1000).toFixed(1));

/**
 * The live view: the desktop viewer playing `__device-stream`'s WebRTC stream of `lease`. Holds until the window
 * closes, Ctrl-C or the lease ends (exit 11); the caller acts on `choice`, no lease is released here. No viewer for this OS, no connection or no video,
 * is a `fallback` for the caller to turn into the screenshot page.
 */
export async function viewLive(
	ctx: CommandContext,
	lease: ViewLease,
	opts: ViewLiveOptions,
	deps: ViewLiveDeps = {}
): Promise<LiveOutcome> {
	const binary = await (deps.ensure ?? ensureViewer)(ctx);
	if (!binary.success) return { kind: "fallback", reason: `no desktop viewer here (${binary.error})` };

	const servers: IceServer[] = opts.ice.mode === "lan" ? [] : opts.ice.servers;
	const args = [
		"--ice",
		opts.ice.mode,
		...(opts.watch ? ["--watch"] : []),
		...(servers.length > 0 ? ["--ice-servers-stdin"] : []),
	];
	const argv = streamArgv(ctx, lease, args, deps.self ?? (() => selfCommand()));
	if (!argv.success) return { kind: "fallback", reason: argv.error };

	const { name } = lease.resource;
	const host = isHostLease(lease) ? lease.resource.host : undefined;
	const where = host ?? "this Mac";
	const onConnected = (phases: Phases) => {
		emitLine(
			ctx,
			opts.json,
			{ leaseId: lease.id, ...(host ? { host } : {}), mode: "stream", watch: opts.watch, phases },
			`${name} on ${where}: live (connected in ${seconds(phases.connected)} s)\n(close the window to keep the device running or shut it down, or Ctrl-C to stop viewing: ${closeHint(opts.releaseOnClose === true, opts.shutdownOnClose === true)})`
		);
	};
	const result = await (deps.run ?? runWardenSession)(ctx, {
		binary: binary.data.path,
		firstLine: firstLine(lease, opts, servers),
		streamArgv: argv.data,
		...(servers.length > 0 ? { configLine: JSON.stringify({ t: "config", iceServers: servers }) } : {}),
		where,
		...(isHostLease(lease) ? {} : { streamEnv: { [VIEW_LEASE_ENV]: lease.id } }),
		leaseAlive: () => leaseAliveBeat(ctx, lease),
		tickMs: deps.tickMs ?? 1000,
		// A viewer downloaded just now gets longer: its first launch (Windows: a Defender scan, the firewall prompt,
		// WebView2's first start) can hold up ICE after the answer is out.
		...(deps.connectTimeoutMs !== undefined
			? { connectTimeoutMs: deps.connectTimeoutMs }
			: binary.data.fresh
				? { connectTimeoutMs: FIRST_CONNECT_TIMEOUT_MS }
				: {}),
		...(opts.signal ? { signal: opts.signal } : {}),
		onConnected,
	});
	return outcome(ctx, lease, opts, result);
}

/** The viewer's first stdin line: a `warden` session for `lease`. */
function firstLine(lease: ViewLease, opts: ViewLiveOptions, servers: IceServer[]): Record<string, unknown> {
	const { name, platform, id } = lease.resource;
	const host = isHostLease(lease) ? lease.resource.host : undefined;
	return {
		kind: "warden",
		deviceId: id,
		title: host ? `${name} · ${host} · warden` : `${name} · warden`,
		platform,
		scope: opts.watch ? "view" : "drive",
		detached: false,
		iceServers: iceServersFor(opts.ice.mode, servers),
	};
}

function outcome(
	ctx: CommandContext,
	lease: ViewLease,
	opts: ViewLiveOptions,
	result: WardenSessionResult
): LiveOutcome {
	if (result.kind === "fallback") {
		return { kind: "fallback", reason: result.reason, ...(result.code !== undefined ? { code: result.code } : {}) };
	}
	if (result.kind === "viewer_failed" || result.kind === "refused") {
		reportError(ctx, "view", `${result.reason}; lease ${lease.id} is kept`);
		return { kind: "done", code: 1 };
	}
	if (result.kind === "superseded") {
		if (!opts.json)
			note(ctx, `another warden view opened ${lease.resource.name}; this one closed and lease ${lease.id} is kept`);
		return { kind: "done", code: 0, choice: "keep" };
	}
	if (result.kind === "lease_gone") {
		reportError(ctx, "view", `lease ${lease.id} ended; the view closed`);
		return { kind: "done", code: 11 };
	}
	const choice = result.kind === "closed" ? result.choice : undefined;
	const kept = choice === undefined ? !opts.releaseOnClose : choice === "keep";
	if (!opts.json && kept) note(ctx, `stopped viewing ${lease.resource.name}; lease ${lease.id} is kept`);
	return { kind: "done", code: 0, ...(choice ? { choice } : {}) };
}
