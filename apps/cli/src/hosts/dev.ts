import type { AppFramework } from "@delacour/warden-core/builds/native-ids";
import type { Platform } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { bareIosLaunchArgs, DEV_CLIENT_ARGS, devClientLaunchArgs } from "../metro";
import type { HostLease } from "./claim";
import { hostMetroUrl, type Tunnel } from "./tunnel";

/**
 * `warden dev --host`: the device is on a host, Metro and the project stay here. One `ssh -R` makes this Metro
 * answer on the host's loopback (see `tunnel.ts`); the dev build is sent and installed there, and the dev client
 * is pointed at the forwarded port. Devtools need nothing more: the app's inspector socket rides the same port.
 */

export type HostDevMetro = { url: string; exited: Promise<number>; stop: () => Promise<void> };

export type HostDevEnd =
	| { kind: "signal" }
	| { kind: "metro"; code: number }
	| { kind: "tunnel"; code: number }
	| { kind: "lease_lost" };

export type HostDevReady = { lease: HostLease; localPort: number; remotePort: number; metroUrl: string };

export type HostDevDeps = {
	/** Ctrl-C / SIGTERM while the session comes up (`hold` has its own once it is up) */
	onSignal: HoldDeps["onSignal"];
	/** `signal` aborts when the bring-up is interrupted: the claim and its wait for the device end early */
	claim: (signal: AbortSignal) => Promise<Result<HostLease>>;
	/** a Metro port here, leased */
	leasePort: () => Promise<Result<{ port: number; leaseId: string }>>;
	startMetro: (port: number) => Promise<Result<HostDevMetro>>;
	/** the dev build resolved here, then sent to and installed on the host's device */
	ensureApp: (lease: HostLease) => Promise<Result<{ source: string; hash: string }>>;
	/** on `host`, where the lease is: a claim may have moved to another Warden Mac */
	openTunnel: (localPort: number, host: string) => Promise<Result<Tunnel>>;
	/** point the app on the host's device at `url` */
	launch: (lease: HostLease, url: string) => Promise<Result<void>>;
	ready: (info: HostDevReady) => void;
	/** until Ctrl-C, Metro exits, the tunnel drops or the host lease is lost */
	hold: (metro: HostDevMetro, tunnel: Tunnel, lease: HostLease) => Promise<HostDevEnd>;
	release: (leaseIds: readonly string[]) => Promise<void>;
};

export type HostDevLaunch = { kind: "launch"; bundleId: string; args: string[] } | { kind: "url"; url: string };

/** The port a bare Android app dials on an emulator (`10.0.2.2:8081`): the forward must listen there on the host. */
export const BARE_ANDROID_PORT = 8081;

/**
 * How the app is pointed at Metro. Dev client: iOS relaunches with `--initialUrl` (no alert), Android opens the deep
 * link. Bare app: iOS relaunches with `-RCT_jsLocation`; Android is only restarted, as it already dials the host's
 * loopback on {@link BARE_ANDROID_PORT}.
 */
export function hostDevLaunch(
	platform: Platform,
	framework: AppFramework,
	bundleId: string,
	scheme: string,
	metroUrl: string
): HostDevLaunch {
	if (framework === "react-native") {
		const args = platform === "ios" ? bareIosLaunchArgs(new URL(metroUrl).host) : [];
		return { kind: "launch", bundleId, args };
	}
	if (platform === "ios") return { kind: "launch", bundleId, args: devClientLaunchArgs(metroUrl, DEV_CLIENT_ARGS) };
	return { kind: "url", url: `${scheme}://expo-development-client/?url=${encodeURIComponent(metroUrl)}` };
}

type Taken = { leaseIds: string[]; metro?: HostDevMetro; tunnel?: Tunnel };

async function teardown(deps: HostDevDeps, taken: Taken): Promise<void> {
	await taken.tunnel?.close();
	await taken.metro?.stop();
	if (taken.leaseIds.length > 0) await deps.release(taken.leaseIds);
}

/** The error of a bring-up that Ctrl-C / SIGTERM ended; `runHostDev` reports it as a clean stop. */
const STOPPED = "interrupted";

/**
 * Each step in turn; whatever a step took is in `taken` before the next one starts, so an interrupt (checked after
 * every step) leaves nothing that `teardown` does not know about.
 */
async function bringUp(
	platform: Platform,
	deps: HostDevDeps,
	taken: Taken,
	signal: AbortSignal
): Promise<Result<HostDevReady>> {
	const lease = await deps.claim(signal);
	if (!lease.success) return lease;
	taken.leaseIds.push(lease.data.id);
	if (signal.aborted) return err(STOPPED);
	const port = await deps.leasePort();
	if (!port.success) return port;
	taken.leaseIds.push(port.data.leaseId);
	// Metro warms up while the build travels to the host
	const [metro, app] = await Promise.all([deps.startMetro(port.data.port), deps.ensureApp(lease.data)]);
	if (metro.success) taken.metro = metro.data;
	if (signal.aborted) return err(STOPPED);
	if (!metro.success) return metro;
	if (!app.success) return app;
	const tunnel = await deps.openTunnel(port.data.port, lease.data.resource.host);
	if (!tunnel.success) return tunnel;
	taken.tunnel = tunnel.data;
	if (signal.aborted) return err(STOPPED);
	const url = hostMetroUrl(platform, tunnel.data.remotePort);
	const launched = await deps.launch(lease.data, url);
	if (!launched.success) return err(`app on ${lease.data.resource.host}: ${launched.error}`);
	return ok({ lease: lease.data, localPort: port.data.port, remotePort: tunnel.data.remotePort, metroUrl: url });
}

/**
 * Bring the session up, hold it, and always take it down again; the error of the step that failed. Ctrl-C / SIGTERM
 * while it comes up is a clean stop like one while it is held: the device was claimed minutes ago by then (a new
 * simulator is waited for), and a process killed there would leave its leases, here and on the host, to their TTL.
 */
export async function runHostDev(platform: Platform, deps: HostDevDeps): Promise<Result<HostDevEnd>> {
	const taken: Taken = { leaseIds: [] };
	const stop = new AbortController();
	const offs = [deps.onSignal("SIGINT", () => stop.abort()), deps.onSignal("SIGTERM", () => stop.abort())];
	const unhook = (): void => {
		for (const off of offs.splice(0)) off();
	};
	try {
		const up = await bringUp(platform, deps, taken, stop.signal);
		unhook();
		if (stop.signal.aborted) return ok({ kind: "signal" });
		if (!up.success) return up;
		deps.ready(up.data);
		const { metro, tunnel } = taken;
		if (metro === undefined || tunnel === undefined) return err("dev --host: nothing to hold");
		return ok(await deps.hold(metro, tunnel, up.data.lease));
	} finally {
		unhook();
		await teardown(deps, taken);
	}
}

export type HoldDeps = {
	onSignal: (signal: "SIGINT" | "SIGTERM", handler: () => void) => () => void;
	every: (ms: number, fn: () => void) => () => void;
	/** whether the local host lease is still here (the keepalive deletes it when the host can't back it) */
	held: () => boolean;
	/** renew the local leases */
	beat: () => void;
};

export const HOLD_CHECK_MS = 5_000;

/** Wait for the first of: Ctrl-C / SIGTERM, Metro exiting, the tunnel dropping, the host lease lost. */
export function holdHostDev(deps: HoldDeps, metro: HostDevMetro, tunnel: Tunnel): Promise<HostDevEnd> {
	const stops: (() => void)[] = [];
	return new Promise<HostDevEnd>((resolve) => {
		const end = (why: HostDevEnd) => {
			for (const stop of stops.splice(0)) stop();
			resolve(why);
		};
		stops.push(deps.onSignal("SIGINT", () => end({ kind: "signal" })));
		stops.push(deps.onSignal("SIGTERM", () => end({ kind: "signal" })));
		stops.push(
			deps.every(HOLD_CHECK_MS, () => {
				if (deps.held()) deps.beat();
				else end({ kind: "lease_lost" });
			})
		);
		void metro.exited.then((code) => end({ kind: "metro", code }));
		void tunnel.exited.then((code) => end({ kind: "tunnel", code }));
	});
}
