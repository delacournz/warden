import type { ClaimOutcome } from "@delacour/warden-core/claim";
import { HEARTBEAT_INTERVAL_MS } from "@delacour/warden-core/config.defaults";
import type { Owner, Platform } from "@delacour/warden-core/types";
import { ENV_NAMES } from "@delacour/warden-e2e/env";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";
import type { EnsureOptions } from "../commands/app";
import type { RemoteRun } from "../commands/batch";
import type { CommandContext } from "../context";
import { releaseDevices } from "../device-lease";
import { type BuildApp, childEnv, INTERRUPTED, type LeaseArgs, type LeaseSession } from "../lease-session";
import { note } from "../output";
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
import { hostDriverArgv } from "./driver";
import { ensureKeepalive } from "./keepalive";
import { lookupHost, reportHostFailure } from "./remote";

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

export type HostRunOptions = {
	/** the command running it, for its notes: `e2e` */
	name: string;
	host: string;
	owner: Owner;
	platform: Platform;
	/** claim flags passed on to the host; the device count comes from the run */
	claim: HostClaimFlags;
	/** the build to send: resolved into this machine's cache, then installed there */
	app: EnsureOptions;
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

/** Env a spec must not inherit from this shell: each names something on this machine. */
const LOCAL_ONLY_ENV: readonly string[] = [
	ENV_NAMES.leaseId,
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

export function hostRun(o: HostRunOptions, deps: HostRunDeps): RemoteRun {
	/** the app's copy on the host, by device */
	const appPaths = new Map<string, string>();
	const leasesByDevice = new Map<string, HostLease>();
	const driverArgvs = new Map<string, string[]>();
	let shutdown = false;

	const release = async (ctx: CommandContext, leases: readonly HostLease[]): Promise<void> => {
		const there = await releaseHostLeases(ctx, leases, { shutdown });
		for (const line of there.notes) note(ctx, `warden ${o.name}: ${line}`);
		for (const line of there.hostNotes) note(ctx, `warden ${o.name}: on ${o.host}: ${line}`);
		if (there.shutdown.length > 0) note(ctx, `warden ${o.name}: shut down on ${o.host}: ${there.shutdown.join(" ")}`);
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

	/** The app sent and installed through one lease, and what that device's jobs get; returns the build's hash. */
	const installOne = async (
		ctx: CommandContext,
		lease: HostLease,
		resolve: HostEnsureDeps["resolve"]
	): Promise<Result<string>> => {
		const ensured = await ensureOnHost(ctx, lease, {
			resolve,
			...(deps.install ? { install: deps.install } : {}),
		});
		if (!ensured.success) return err(`app on ${lease.resource.name} (${o.host}): ${ensured.error}`);
		const argv = hostDriverArgv(ctx, lease);
		if (!argv.success) return argv;
		appPaths.set(lease.resource.id, ensured.data.hostPath);
		driverArgvs.set(lease.resource.id, argv.data);
		leasesByDevice.set(lease.resource.id, lease);
		return ok(ensured.data.hash);
	};

	/** The build (resolved once) on each device in turn. */
	const install = async (
		ctx: CommandContext,
		leases: readonly HostLease[],
		aborted: () => boolean
	): Promise<Result<{ hash: string }>> => {
		let built: ReturnType<BuildApp> | undefined;
		const resolve: HostEnsureDeps["resolve"] = (buildCtx) => {
			built ??= deps.buildApp(buildCtx, o.owner, o.platform, o.app);
			return built;
		};
		let hash = "";
		for (const lease of leases) {
			if (aborted()) return err(INTERRUPTED);
			const installed = await installOne(ctx, lease, resolve);
			if (!installed.success) return installed;
			hash = installed.data;
		}
		return aborted() ? err(INTERRUPTED) : ok({ hash });
	};

	const claimInput = (ctx: CommandContext, args: LeaseArgs, signal: AbortSignal | undefined): HostClaimInput => ({
		host: o.host,
		platform: o.platform,
		owner: o.owner,
		ttlMs: args.flags.ttlMs,
		pid: deps.pid,
		remoteArgs: hostClaimArgs({ ...o.claim, count: String(args.flags.request.count) }),
		onWait: (line) => ctx.err(ctx.ui.color.dim(`${o.host}: ${line}`)),
		...(signal ? { signal } : {}),
		...(args.flags.label !== undefined ? { label: args.flags.label } : {}),
		...(o.warm === false ? { warm: false } : {}),
	});

	const claim = async (
		ctx: CommandContext,
		args: LeaseArgs,
		{ aborted, signal }: { aborted: () => boolean; signal?: AbortSignal }
	): AsyncResult<LeaseSession> => {
		const host = lookupHost(ctx, o.host);
		if (!host.success) return host;
		const refused = relayedCountRefusal(o.host, host.data.relay !== undefined, args.flags.request.count);
		if (refused !== undefined) return err(refused);
		const claimed = await claimOnHost(ctx, claimInput(ctx, args, signal), deps.ready ? { ready: deps.ready } : {});
		if (!claimed.success) return claimed;
		const leases = claimed.data.claimed.map((c) => c.lease);
		let stop = (): void => {};
		const releaseAll = async (): Promise<void> => {
			stop();
			await release(ctx, leases);
		};
		try {
			(deps.keepalive ?? ensureKeepalive)(ctx, o.host);
			stop = beat(ctx, leases);
			const installed = await install(ctx, leases, aborted);
			if (!installed.success) {
				await releaseAll();
				return installed;
			}
			const outcome = outcomeOf(claimed.data.claimed);
			const env = childEnv(ctx.env, outcome, []);
			for (const name of LOCAL_ONLY_ENV) delete env[name];
			env.WARDEN_APP_HASH = installed.data.hash;
			return ok({
				outcome,
				claims: [outcome],
				ports: [],
				env,
				leaseIds: leases.map((l) => l.id),
				release: releaseAll,
				claimMore: async () => err("a host run claims every device up front"),
			});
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
				...(appPath !== undefined ? { [ENV_NAMES.appPath]: appPath } : {}),
			};
		},
		shutdownOnRelease: () => {
			shutdown = true;
		},
		reportClaimError: (ctx, error) => reportHostFailure(ctx, o.name, error),
	};
}
