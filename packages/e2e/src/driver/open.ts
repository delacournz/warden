import { bunExec, type Exec } from "@delacour/warden-core/exec";
import { androidTools } from "@delacour/warden-core/providers/android";
import { wardenHome } from "@delacour/warden-core/store";
import { isPhysicalIosId } from "@delacour/warden-core/types";
import { type StoreOpener, sharedStoreOpener } from "../conditions/lease-store";
import type { E2eEnv } from "../env";
import type { DriverFactory } from "../session";
import { type AndroidDriverOptions, openAndroidDriver } from "./android/android-driver";
import { androidStateDir, createAndroidStateStore } from "./android/android-state";
import { uiadFromEnv } from "./android/uiad-backend";
import { type ClockRecorder, leaseClockRecorder } from "./clock-recorder";
import type { Driver, DriverResult } from "./driver.types";
import { type OpenIosDeviceDriverOptions, openIosDeviceDriver } from "./ios/device/device-driver";
import { type OpenIosDriverOptions, openIosDriver } from "./ios/ios-driver";
import { stdioTransport, wardenSafeSpawn } from "./ios/simd-transport";
import { lazyLeaseNetworkProxy, type NetworkProxyPort } from "./network-proxy";
import { connectRemoteDriver } from "./remote/remote-client";

/**
 * Test seams for {@link openDriver}: everything the platform openers inject except what the env supplies.
 * `android` carries the Android-only seams (`adb` path, resident-shell spawn, binary runner, clock).
 */
export type OpenDriverDeps = Omit<OpenIosDriverOptions, "udid" | "env" | "exec"> & {
	exec?: Exec;
	/** bundle ids warden installed on a physical iPhone earlier (the `installs` table): the only others `app.uninstall` may touch */
	ownedBundles?: readonly string[];
	android?: Omit<AndroidDriverOptions, "serial" | "exec" | "log" | "adb"> & { adb?: string };
	/** opens the lease store for the shaping proxy; default: the spec process's shared connection */
	openStore?: StoreOpener;
};

/**
 * The shaping proxy of the spec's lease (`WARDEN_LEASE_ID`), built lazily: nothing opens the store or starts a
 * process until a network condition asks for it. None without a lease id, so `network` answers `E_UNSUPPORTED`.
 */
export function leaseProxyFor(env: E2eEnv, deps: OpenDriverDeps = {}): NetworkProxyPort | undefined {
	if (env.leaseId === undefined) return undefined;
	return lazyLeaseNetworkProxy({
		leaseId: env.leaseId,
		env: process.env,
		now: Date.now,
		openStore: deps.openStore ?? sharedStoreOpener(process.env),
		command: env.netproxyCommand,
	});
}

/**
 * Records the clock the driver sets on the spec's lease (`leaseClockRecorder`), opening the store on the first
 * change. Best effort: a store that fails is logged and never fails the clock call. None without a lease id.
 */
export function leaseClockRecorderFor(env: E2eEnv, deps: OpenDriverDeps = {}): ClockRecorder | undefined {
	const leaseId = env.leaseId;
	if (leaseId === undefined) return undefined;
	const open = deps.openStore ?? sharedStoreOpener(process.env);
	return (condition) => {
		try {
			const store = open();
			if (!store.success) throw new Error(store.error);
			leaseClockRecorder(store.data, leaseId)(condition);
		} catch (error) {
			stderrLog(
				`[warden-e2e] could not record the clock condition on lease ${leaseId}: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	};
}

/** `WARDEN_E2E_DEBUG=1` logs every helper op and simctl call with its duration to stderr. */
export const DEBUG_ENV = "WARDEN_E2E_DEBUG";

const stderrLog = (line: string): void => {
	process.stderr.write(`${line}\n`);
};

/** The lease's network proxy and clock recorder, each unless the caller passed its own (`given`). */
function leaseSeams(
	env: E2eEnv,
	deps: OpenDriverDeps,
	given: {
		networkProxy?: ReturnType<typeof leaseProxyFor>;
		clockRecorder?: ReturnType<typeof leaseClockRecorderFor>;
	}
): {
	networkProxy?: NonNullable<ReturnType<typeof leaseProxyFor>>;
	clockRecorder?: NonNullable<ReturnType<typeof leaseClockRecorderFor>>;
} {
	const networkProxy = given.networkProxy ?? leaseProxyFor(env, deps);
	const clockRecorder = given.clockRecorder ?? leaseClockRecorderFor(env, deps);
	return {
		...(networkProxy === undefined ? {} : { networkProxy }),
		...(clockRecorder === undefined ? {} : { clockRecorder }),
	};
}

/**
 * The Android opener's options: the env's serial and app package, the `state` store under `<wardenHome>/android`
 * (a caller's own `android.state` wins) that remembers the dump route that worked and the animation scales to put
 * back, the resident `warden-uiad` server (unless `WARDEN_ANDROID_UIAD=0`, a caller's own `android.uiad`, or an injected
 * shell `spawn`, which is a test that must never reach a real `adb`), and the injected seams.
 */
export function androidOptions(env: E2eEnv, deps: OpenDriverDeps, debug: boolean): AndroidDriverOptions {
	const android: NonNullable<OpenDriverDeps["android"]> = deps.android ?? {};
	const log = deps.log ?? (debug ? stderrLog : undefined);
	return {
		...android,
		...leaseSeams(env, deps, android),
		serial: env.udid,
		adb: android.adb ?? androidTools(process.env).adb,
		exec: deps.exec ?? bunExec,
		appPackage: android.appPackage ?? env.bundleId,
		...(android.uiad === undefined && android.spawn === undefined ? { uiad: uiadFromEnv(process.env) } : {}),
		state:
			android.state ??
			createAndroidStateStore({
				dir: androidStateDir(deps.wardenHome ?? wardenHome(process.env)),
				...(log ? { log } : {}),
			}),
		...(log ? { log } : {}),
	};
}

/** The physical iPhone opener's options: the env's udid, runner socket, app and bundle id, and the injected seams. */
export function deviceOptions(env: E2eEnv, deps: OpenDriverDeps, debug: boolean): OpenIosDeviceDriverOptions {
	const log = deps.log ?? (debug ? stderrLog : undefined);
	return {
		udid: env.udid,
		env,
		exec: deps.exec ?? bunExec,
		...(deps.defaultTimeoutMs ? { defaultTimeoutMs: deps.defaultTimeoutMs } : {}),
		...(deps.ownedBundles ? { ownedBundles: deps.ownedBundles } : {}),
		...(deps.now ? { now: deps.now } : {}),
		...(deps.sleep ? { sleep: deps.sleep } : {}),
		...(log ? { log } : {}),
	};
}

/**
 * A warden host's device (`WARDEN_HOST_DRIVER`): the host's warden serves the device's driver on the stdio of that
 * command (ssh), so every call crosses it. Closing the driver ends the command.
 */
async function openHostDriver(env: E2eEnv, cmd: readonly string[]): DriverResult<Driver> {
	const client = await connectRemoteDriver({
		// on a relayed host the command starts with warden itself
		transport: stdioTransport({ cmd, spawn: wardenSafeSpawn }),
		label: env.host ?? "host",
		readyTimeoutMs: 30_000,
	});
	return client.success ? { success: true, data: client.data.driver() } : client;
}

function openIos(env: E2eEnv, deps: OpenDriverDeps, debug: boolean): DriverResult<Driver> {
	if (isPhysicalIosId(env.udid)) return openIosDeviceDriver(deviceOptions(env, deps, debug));
	return openIosDriver({
		...deps,
		...leaseSeams(env, deps, deps),
		udid: env.udid,
		bundleId: env.bundleId,
		env,
		exec: deps.exec ?? bunExec,
		debug,
		...(deps.log ? {} : debug ? { log: stderrLog } : {}),
	});
}

/** Open the `Driver` for the device in `env`: a host's device over its command, else by platform. Android deep links go to `env.bundleId` only. */
export async function openDriver(env: E2eEnv, deps: OpenDriverDeps = {}): DriverResult<Driver> {
	if (env.hostDriver !== undefined) return openHostDriver(env, env.hostDriver);
	const debug = deps.debug ?? process.env[DEBUG_ENV] === "1";
	return env.platform === "ios" ? openIos(env, deps, debug) : openAndroidDriver(androidOptions(env, deps, debug));
}

/** What the session uses when no factory is passed; `preload.ts` registers it with `setDefaultDriverFactory`. */
export const defaultDriverFactory: DriverFactory = (env) => openDriver(env);
