import { readArtifact } from "@delacour/warden-core/builds/artifact";
import { forgetInstall } from "@delacour/warden-core/builds/cache";
import { HOST_OWNER_ENV } from "@delacour/warden-core/hosts/registry";
import { isLeaseAlive, processAlive } from "@delacour/warden-core/liveness";
import { sameOwner } from "@delacour/warden-core/types";
import type { DeviceLogService } from "@delacour/warden-e2e/devtools/device-log";
import type { NativeLogDeps } from "@delacour/warden-e2e/devtools/native-log";
import type { Driver } from "@delacour/warden-e2e/driver/driver.types";
import { ok, type Result } from "@delacour/warden-types/result";
import type { UiDevice } from "../agent-ui/device";
import { resolveOwner } from "../claim-flags";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { reportError } from "../output";

/** What `__driver-serve` reaches the outside world through; tests inject the driver and the two pipes. */
export type DriverServeDeps = {
	/** open the leased device's driver (default: the one `warden ui` uses, `uiDriver`) */
	openDriver?: (ctx: CommandContext, device: UiDevice) => Promise<Result<Driver, string>>;
	/** the request stream (default: this process's stdin) */
	input?: () => ReadableStream<Uint8Array>;
	/** where replies go (default: this process's stdout, flushed per write) */
	write?: (bytes: Uint8Array) => void;
	/** how this machine reads a device's log for `nativeLog.window` (default: `simctl` / `adb` here) */
	nativeLog?: NativeLogDeps;
};

const SCOPE = "__driver-serve";
/** exit codes: 1 bad arguments · 2 the lease is unknown, dead, not a device or not the caller's (nor `warden view`'s pick) · 3 no driver */
const EXIT_LEASE = 2;
const EXIT_ENGINE = 3;

async function defaultOpenDriver(ctx: CommandContext, device: UiDevice): Promise<Result<Driver, string>> {
	const { uiDriver } = await import("../agent-ui/ui-driver");
	const opened = await uiDriver(ctx, device);
	return opened.success ? ok(opened.data) : { success: false, error: opened.error.message };
}

function stdoutWrite(): (bytes: Uint8Array) => void {
	const writer = Bun.stdout.writer();
	return (bytes) => {
		writer.write(bytes);
		writer.flush();
	};
}

/**
 * `warden view` sets this on its local `__device-stream` child to the lease it picked: the child's own owner is the
 * view process (a plain terminal's `kind: "user"` owner is its ppid), so it streams that one lease whoever owns it,
 * as the view does. Ignored under `__host-serve` (`WARDEN_HOST_OWNER`): a laptop never borrows a host's lease.
 */
export const VIEW_LEASE_ENV = "WARDEN_VIEW_LEASE";

/** `warden view` picked lease `id` for this process (see `VIEW_LEASE_ENV`). */
export function viewPicked(ctx: CommandContext, id: string): boolean {
	return ctx.env[VIEW_LEASE_ENV] === id && !ctx.env[HOST_OWNER_ENV];
}

/** The caller's live device lease `id` (any owner's with `anyOwner`), or why it cannot be served. */
export function leasedDevice(
	ctx: CommandContext,
	id: string,
	opts: { anyOwner?: boolean } = {}
): Result<UiDevice, string> {
	const lease = ctx.store().getLease(id);
	if (lease === undefined) return { success: false, error: `no lease ${id}` };
	if (!isLeaseAlive(lease, ctx.now(), processAlive)) return { success: false, error: `lease ${id} has expired` };
	if (lease.resource.kind !== "device") return { success: false, error: `lease ${id} is not a device lease` };
	if (!opts.anyOwner && !sameOwner(lease.owner, resolveOwner(ctx)))
		return { success: false, error: `lease ${id} is not yours` };
	const { id: udid, platform, name } = lease.resource;
	return ok({ udid, platform, name, lease, action: "own", source: "lease" });
}

/** how long one answer of {@link leaseWatch} is reused, so a served op costs at most one store read a second */
export const LEASE_CHECK_MS = 1000;

export type LeaseWatch = {
	/** whether the caller still holds the lease; read from the store at most once per {@link LEASE_CHECK_MS} */
	held(): boolean;
	/** why it is not held, once `held()` has said no */
	lost(): string | undefined;
};

/**
 * Whether device lease `id` is still the caller's and alive ({@link leasedDevice}), for a channel that stays open:
 * asked before each thing it does for the caller. Once the lease is gone it stays gone.
 */
export function leaseWatch(ctx: CommandContext, id: string, opts: { anyOwner?: boolean } = {}): LeaseWatch {
	let readAt: number | undefined;
	let lost: string | undefined;
	return {
		held() {
			if (lost !== undefined) return false;
			const now = ctx.now();
			// a clock set back must not make one answer last longer
			if (readAt !== undefined && now >= readAt && now - readAt < LEASE_CHECK_MS) return true;
			const device = leasedDevice(ctx, id, opts);
			readAt = now;
			if (!device.success) lost = device.error;
			return device.success;
		},
		lost: () => lost,
	};
}

/**
 * The {@link leaseWatch} of a long-running command served to a host caller (`WARDEN_HOST_OWNER`) on `--lease id`.
 * Undefined for a run on this machine, where observing a device needs no lease.
 */
export function servedLeaseWatch(ctx: CommandContext, id: string | undefined): LeaseWatch | undefined {
	return id !== undefined && ctx.env[HOST_OWNER_ENV] ? leaseWatch(ctx, id) : undefined;
}

/**
 * `driver` whose `app.install` also forgets this machine's record of what `app ensure` last installed for that app: a
 * laptop's build replaced it, so the next ensure here must not call the recorded build installed.
 */
function forgettingInstalls(ctx: CommandContext, device: UiDevice, driver: Driver): Driver {
	const install: Driver["app"]["install"] = async (path) => {
		const done = await driver.app.install(path);
		const artifact = await readArtifact(ctx.exec, path, ctx.env);
		if (artifact.success && artifact.data.bundleId !== undefined) {
			forgetInstall(ctx.store(), device.platform, device.udid, artifact.data.bundleId);
		}
		return done;
	};
	return {
		...driver,
		// read per response, not copied once: the Android driver narrows it when it gives up on its resident server
		get capabilities() {
			return driver.capabilities;
		},
		app: { ...driver.app, install },
	};
}

/** Reads the served device's log for the caller, while it still holds `lease`. */
async function deviceLogService(
	ctx: CommandContext,
	lease: string,
	driver: Driver,
	deps: NativeLogDeps | undefined,
	watch: LeaseWatch
): Promise<DeviceLogService> {
	const [{ createDeviceLogService }, { realNativeLogDeps }, { androidTools }] = await Promise.all([
		import("@delacour/warden-e2e/devtools/device-log"),
		import("@delacour/warden-e2e/devtools/native-log"),
		import("@delacour/warden-core/providers/android"),
	]);
	return createDeviceLogService({
		deps: deps ?? realNativeLogDeps(ctx.exec, androidTools(ctx.env).adb),
		device: { platform: driver.platform, id: driver.id },
		held: () => watch.held(),
		leasedAt: () => ctx.store().getLease(lease)?.acquiredAt,
	});
}

/**
 * How long a stop waits for the op in flight before it closes the driver. Well under the 5 s after which the uplink
 * kills a dropped laptop's processes (`hosts/uplink.ts` `KILL_GRACE_MS`): closing (on Android, TalkBack off and the
 * device's settings restored) needs the rest.
 */
const OP_WAIT_MS = 2_000;

async function serve(ctx: CommandContext, deps: DriverServeDeps, opts: { lease?: string }): Promise<number> {
	if (opts.lease === undefined) {
		reportError(ctx, SCOPE, "--lease is required");
		return 1;
	}
	const device = leasedDevice(ctx, opts.lease);
	if (!device.success) {
		reportError(ctx, SCOPE, device.error);
		return EXIT_LEASE;
	}
	const opened = await (deps.openDriver ?? defaultOpenDriver)(ctx, device.data);
	if (!opened.success) {
		reportError(ctx, SCOPE, `cannot open ${device.data.udid}: ${opened.error}`);
		return EXIT_ENGINE;
	}
	const { defaultPathRoots, serveDriverStdio } = await import("@delacour/warden-e2e/driver/remote/remote-server");
	const watch = leaseWatch(ctx, opts.lease);
	const server = serveDriverStdio({
		driver: forgettingInstalls(ctx, device.data, opened.data),
		deviceLog: await deviceLogService(ctx, opts.lease, opened.data, deps.nativeLog, watch),
		held: () => watch.held(),
		pathRoots: defaultPathRoots(opened.data.id, ctx.env),
		input: deps.input?.() ?? Bun.stdin.stream(),
		write: deps.write ?? stdoutWrite(),
		stopWaitMs: OP_WAIT_MS,
		...(device.data.platform === "android" ? { alertIn: "android" as const } : {}),
		log: (line) => ctx.err(line),
	});
	const stop = () => void server.stop();
	// `on`, not `once`, and until it stopped: a second signal (the uplink sends two when a laptop drops) must not kill this
	// before the driver closed
	process.on("SIGTERM", stop);
	process.on("SIGHUP", stop);
	try {
		await server.finished;
		await server.stop();
	} finally {
		process.off("SIGTERM", stop);
		process.off("SIGHUP", stop);
	}
	const lost = watch.lost();
	if (lost === undefined) return 0;
	reportError(ctx, SCOPE, `${lost}: the channel is closed`);
	return EXIT_LEASE;
}

/**
 * `warden __driver-serve --lease <id>`: serve the caller's leased device's driver on stdin / stdout (the
 * `@delacour/warden-e2e/driver/remote` protocol) until stdin ends. Run on a host over `ssh` by a laptop's
 * `warden ui` / `warden e2e`; stdout carries only the protocol, logs go to stderr. The lease is checked again before
 * every op ({@link leaseWatch}): once it is released, expired or another owner's, that op is answered
 * `E_BAD_REQUEST` (`detail.reason` `lease_lost`) and the channel ends. Exit 0 ended · 1 bad arguments ·
 * 2 the lease is unknown, expired, not a device or not the caller's (at the start or later) · 3 the driver could not
 * be opened.
 */
export function createDriverServeCommand(deps: DriverServeDeps = {}) {
	return defineCommand({
		name: "__driver-serve",
		summary: "serve a leased device's driver on stdin/stdout for a remote warden (internal)",
		hidden: true,
		register: (cmd, ctx, done) => {
			cmd.option("--lease <id>").action(async (opts) => done(await serve(ctx, deps, opts)));
		},
	});
}

export const driverServeCommand = createDriverServeCommand();
