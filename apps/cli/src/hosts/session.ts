import type { ClaimOutcome } from "@delacour/warden-core/claim";
import { HEARTBEAT_INTERVAL_MS } from "@delacour/warden-core/config.defaults";
import { PRIORITY } from "@delacour/warden-core/queue";
import type { Owner, Platform } from "@delacour/warden-core/types";
import { ENV_NAMES } from "@delacour/warden-e2e/env";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";
import { resolvePriority } from "../claim-flags";
import type { EnsureOptions } from "../commands/app";
import type { RemoteRun } from "../commands/batch";
import type { CommandContext } from "../context";
import { releaseDevices } from "../device-lease";
import {
	type BuildApp,
	buildAppIntoCache,
	childEnv,
	INTERRUPTED,
	type LeaseArgs,
	type LeaseSession,
} from "../lease-session";
import { note } from "../output";
import type { ReplaceHost } from "./acquire-host";
import { ensureOnHost, type HostEnsureDeps } from "./app";
import {
	claimOnHost,
	type HostClaimDeps,
	type HostClaimed,
	type HostClaimFlags,
	type HostClaimInput,
	type HostLease,
	heartbeatHostLeases,
	hostClaimArgs,
	loseHostLeases,
	releaseHostLeases,
} from "./claim";
import { isPickedHost } from "./cloud";
import { hostDriverArgv } from "./driver";
import { ensureKeepalive } from "./keepalive";
import { lookupHost, reportHostFailure } from "./remote";
import { RELAY_NO_TUNNEL } from "./tunnel";

/**
 * A run on a host's devices: claim them there, send and install the app through each lease, give every job the
 * host's driver, and release there and here. Nothing in it runs simctl / adb on this machine.
 */

/**
 * A relay allows 8 open channels per person per runner, and each device's driver holds one for the whole run:
 * two are left for the heartbeats and another command.
 */
export const RELAYED_MAX_DEVICES = 6;

function relayedCountRefusal(host: string, relayed: boolean, count: number): string | undefined {
	if (!relayed || count <= RELAYED_MAX_DEVICES) return undefined;
	return `${host} is relayed: a run there takes --count ${RELAYED_MAX_DEVICES} at most (relay channels)`;
}

/**
 * What no host `auto` or `cloud` picks could do for a run, asked before one is picked: it may be a Mac that has to
 * start first, and that costs money. `forwards`: the run needs a port forward (Metro, `--port`). `devices`: how many
 * it claims, once its jobs are known.
 */
export function pickedHostRefusal(host: string, run: { forwards: boolean; devices?: number }): string | undefined {
	if (!isPickedHost(host)) return undefined;
	const runner = "a runner of your organization";
	return run.forwards ? `${runner} ${RELAY_NO_TUNNEL}` : relayedCountRefusal(runner, true, run.devices ?? 1);
}

/**
 * The run's effective queue priority (`--priority`, else `WARDEN_PRIORITY`, else the command's default), as the host
 * claim's `--priority`: the host applies its own default otherwise. A host's key grant takes names only, so a number
 * is sent as the named level at or below it.
 */
function hostPriority(flags: LeaseArgs["flags"], env: Record<string, string | undefined>): Result<string> {
	const priority = resolvePriority(flags, env);
	if (!priority.success) return priority;
	const [name] = Object.entries(PRIORITY)
		.filter(([, value]) => value <= priority.data)
		.sort(([, a], [, b]) => b - a)
		.map(([level]) => level);
	return ok(name ?? "low");
}

export type HostRunOptions = {
	/** the command running it, for its notes: `e2e` */
	name: string;
	host: string;
	/** nobody named the host: see `HostClaimInput` */
	replace?: ReplaceHost | undefined;
	owner: Owner;
	platform: Platform;
	/** claim flags passed on to the host; the device count and priority come from the run */
	claim: HostClaimFlags;
	/** the build to send: resolved into this machine's cache, then installed there; undefined: claim only */
	app?: EnsureOptions | undefined;
	/** false: send the app without first waiting for a claimed iOS device to answer (`--no-warm`, `warmDrivers: false`) */
	warm?: boolean;
};

export type HostRunDeps = {
	/** pid recorded on the local leases */
	pid: number;
	every: (ms: number, fn: () => void) => () => void;
	buildApp: BuildApp;
	install?: HostEnsureDeps["install"];
	/** start the host's detached keepalive (default: `ensureKeepalive`) */
	keepalive?: (ctx: CommandContext, host: string) => void;
	/** wait until the claimed iOS devices answer (default: `awaitHostDevices`) */
	ready?: HostClaimDeps["ready"];
};

/** What a command that takes `--host` injects for it (tests); the rest defaults to the real effects. */
export type HostSideDeps = {
	/** build the run's app into the cache, no device (default: `buildAppIntoCache`) */
	buildApp?: BuildApp;
	/** send and install a build on a host's device (default: `installOnHost`) */
	installOnHost?: HostEnsureDeps["install"];
	/** start the host's detached keepalive (default: `ensureKeepalive`) */
	keepalive?: (ctx: CommandContext, host: string) => void;
	/** wait until the claimed iOS devices answer (default: `awaitHostDevices`) */
	hostReady?: HostClaimDeps["ready"];
};

export function hostRunDeps(deps: HostSideDeps & Pick<HostRunDeps, "pid" | "every">): HostRunDeps {
	return {
		pid: deps.pid,
		every: deps.every,
		buildApp: deps.buildApp ?? buildAppIntoCache,
		...(deps.installOnHost ? { install: deps.installOnHost } : {}),
		...(deps.keepalive ? { keepalive: deps.keepalive } : {}),
		...(deps.hostReady ? { ready: deps.hostReady } : {}),
	};
}

/** Env a spec must not inherit from this shell: each names something on this machine. */
const LOCAL_ONLY_ENV: readonly string[] = [
	ENV_NAMES.leaseId,
	ENV_NAMES.hostLease,
	ENV_NAMES.simdSocket,
	ENV_NAMES.iosRunnerSocket,
	ENV_NAMES.metroUrl,
	ENV_NAMES.perf,
	ENV_NAMES.conditions,
	ENV_NAMES.cameraFeeds,
	"WARDEN_AFTER_REBOOT",
];

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function outcomeOf(claimed: readonly HostClaimed[]): ClaimOutcome {
	return {
		claimed: claimed.map(({ lease }) => ({
			lease,
			device: {
				platform: lease.resource.platform,
				id: lease.resource.id,
				name: lease.resource.name,
				state: "booted",
				// the host's inventory is not this machine's: nothing here may treat it as a device to manage
				wardenCreated: false,
			},
			action: "reuse",
		})),
		reclaimed: [],
	};
}

/** The session a claimed (and prepared) set of a host's devices runs as. */
function sessionOf(
	ctx: CommandContext,
	claimed: readonly HostClaimed[],
	appHash: string | undefined,
	release: () => Promise<void>
): LeaseSession {
	const outcome = outcomeOf(claimed);
	const env = childEnv(ctx.env, outcome, []);
	for (const name of LOCAL_ONLY_ENV) delete env[name];
	// with no app, this shell's build is not what is on the host's device
	delete env[ENV_NAMES.appPath];
	delete env.WARDEN_APP_HASH;
	if (appHash !== undefined) env.WARDEN_APP_HASH = appHash;
	return {
		outcome,
		claims: [outcome],
		ports: [],
		env,
		leaseIds: claimed.map((c) => c.lease.id),
		release,
		claimMore: async () => err("a host run claims every device up front"),
	};
}

export function hostRun(o: HostRunOptions, deps: HostRunDeps): RemoteRun {
	/** the app's copy on the host, by device */
	const appPaths = new Map<string, string>();
	const leasesByDevice = new Map<string, HostLease>();
	const driverArgvs = new Map<string, string[]>();
	let shutdown = false;
	/** where the devices are: the claim may have moved to another Warden Mac */
	let hostName = o.host;

	const release = async (ctx: CommandContext, leases: readonly HostLease[]): Promise<void> => {
		const there = await releaseHostLeases(ctx, leases, { shutdown });
		for (const line of there.notes) note(ctx, `warden ${o.name}: ${line}`);
		for (const line of there.hostNotes) note(ctx, `warden ${o.name}: on ${hostName}: ${line}`);
		if (there.shutdown.length > 0) note(ctx, `warden ${o.name}: shut down on ${hostName}: ${there.shutdown.join(" ")}`);
		await releaseDevices(
			ctx,
			leases.map((l) => l.id),
			{ touch: false }
		);
	};

	/** Keeps the leases while this process works; the detached keepalive covers a stalled or killed one. */
	const beat = (ctx: CommandContext, leases: readonly HostLease[]): (() => void) =>
		deps.every(HEARTBEAT_INTERVAL_MS, () => {
			ctx.store().heartbeat(
				leases.map((l) => l.id),
				ctx.now()
			);
			void heartbeatHostLeases(ctx, leases)
				.then((beaten) => {
					if (beaten.gone.length > 0) loseHostLeases(ctx, beaten.gone, "remote_gone");
				})
				.catch(() => undefined);
		});

	/** What the jobs of one lease's device get to reach it. */
	const register = (ctx: CommandContext, lease: HostLease): Result<void> => {
		const argv = hostDriverArgv(ctx, lease);
		if (!argv.success) return argv;
		driverArgvs.set(lease.resource.id, argv.data);
		leasesByDevice.set(lease.resource.id, lease);
		return ok(undefined);
	};

	/** The app sent and installed through one lease; returns the build's hash. */
	const installOne = async (
		ctx: CommandContext,
		lease: HostLease,
		resolve: HostEnsureDeps["resolve"]
	): Promise<Result<string>> => {
		const ensured = await ensureOnHost(ctx, lease, {
			resolve,
			...(deps.install ? { install: deps.install } : {}),
		});
		if (!ensured.success) return err(`app on ${lease.resource.name} (${hostName}): ${ensured.error}`);
		appPaths.set(lease.resource.id, ensured.data.hostPath);
		return ok(ensured.data.hash);
	};

	/** The build (resolved once) on each device in turn; with no app, nothing is sent. */
	const install = async (
		ctx: CommandContext,
		leases: readonly HostLease[],
		app: EnsureOptions,
		aborted: () => boolean
	): Promise<Result<{ hash: string }>> => {
		let built: ReturnType<BuildApp> | undefined;
		const resolve: HostEnsureDeps["resolve"] = (buildCtx) => {
			built ??= deps.buildApp(buildCtx, o.owner, o.platform, app);
			return built;
		};
		let hash = "";
		for (const lease of leases) {
			if (aborted()) return err(INTERRUPTED);
			const installed = await installOne(ctx, lease, resolve);
			if (!installed.success) return installed;
			hash = installed.data;
		}
		return ok({ hash });
	};

	/** Each claimed device made reachable, then given the app; the build's hash (undefined with no app). */
	const prepare = async (
		ctx: CommandContext,
		leases: readonly HostLease[],
		aborted: () => boolean
	): Promise<Result<{ hash?: string }>> => {
		for (const lease of leases) {
			const registered = register(ctx, lease);
			if (!registered.success) return registered;
		}
		const sent = o.app === undefined ? ok({}) : await install(ctx, leases, o.app, aborted);
		if (!sent.success) return sent;
		return aborted() ? err(INTERRUPTED) : sent;
	};

	const claimInput = (
		ctx: CommandContext,
		args: LeaseArgs,
		signal: AbortSignal | undefined,
		priority: string
	): HostClaimInput => ({
		host: hostName,
		platform: o.platform,
		owner: o.owner,
		ttlMs: args.flags.ttlMs,
		pid: deps.pid,
		remoteArgs: hostClaimArgs({ ...o.claim, count: String(args.flags.request.count), priority }),
		onWait: (line, name) => ctx.err(ctx.ui.color.dim(`${name}: ${line}`)),
		...(signal ? { signal } : {}),
		...(args.flags.label !== undefined ? { label: args.flags.label } : {}),
		...(o.warm === false ? { warm: false } : {}),
		...(o.replace !== undefined ? { replace: o.replace } : {}),
	});

	const claim = async (
		ctx: CommandContext,
		args: LeaseArgs,
		{ aborted, signal }: { aborted: () => boolean; signal?: AbortSignal }
	): AsyncResult<LeaseSession> => {
		const host = lookupHost(ctx, hostName);
		if (!host.success) return host;
		const refused = relayedCountRefusal(hostName, host.data.relay !== undefined, args.flags.request.count);
		if (refused !== undefined) return err(refused);
		const priority = hostPriority(args.flags, ctx.env);
		if (!priority.success) return priority;
		const input = claimInput(ctx, args, signal, priority.data);
		const claimed = await claimOnHost(ctx, input, deps.ready ? { ready: deps.ready } : {});
		if (!claimed.success) return claimed;
		hostName = claimed.data.host.name;
		const leases = claimed.data.claimed.map((c) => c.lease);
		let stop = (): void => {};
		const releaseAll = async (): Promise<void> => {
			stop();
			await release(ctx, leases);
		};
		try {
			(deps.keepalive ?? ensureKeepalive)(ctx, hostName);
			stop = beat(ctx, leases);
			const prepared = await prepare(ctx, leases, aborted);
			if (!prepared.success) {
				await releaseAll();
				return prepared;
			}
			return ok(sessionOf(ctx, claimed.data.claimed, prepared.data.hash, releaseAll));
		} catch (error) {
			await releaseAll();
			return err(message(error));
		}
	};

	return {
		claim,
		jobEnv: (udid) => {
			const lease = leasesByDevice.get(udid);
			const argv = driverArgvs.get(udid);
			const appPath = appPaths.get(udid);
			if (lease === undefined || argv === undefined) return {};
			return {
				[ENV_NAMES.host]: lease.resource.host,
				[ENV_NAMES.hostDriver]: JSON.stringify(argv),
				[ENV_NAMES.hostLease]: lease.resource.remoteLeaseId,
				...(appPath !== undefined ? { [ENV_NAMES.appPath]: appPath } : {}),
			};
		},
		shutdownOnRelease: () => {
			shutdown = true;
		},
		reportClaimError: (ctx, error) => reportHostFailure(ctx, o.name, error),
	};
}
