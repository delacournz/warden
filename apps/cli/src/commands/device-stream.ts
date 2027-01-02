import { existsSync, realpathSync } from "node:fs";
import { leaseEnding } from "@delacour/warden-core/lease-ending";
import { wardenHome } from "@delacour/warden-core/store";
import { isPhysicalIosId } from "@delacour/warden-core/types";
import type { Driver, DriverError, DriverResult } from "@delacour/warden-e2e/driver/driver.types";
import { driverError } from "@delacour/warden-e2e/driver/errors";
import { locateHelper } from "@delacour/warden-e2e/driver/ios/locate-helper";
import type { StreamService } from "@delacour/warden-e2e/driver/remote/remote-server";
import { ok, type Result } from "@delacour/warden-types/result";
import type { ConditionsDeps } from "../agent-ui/conditions-types";
import type { UiDevice } from "../agent-ui/device";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { deletedOnShutdown, keepRunningReason } from "../device-shutdown";
import { isTailnetIp, STREAM_TAILNET_ENV } from "../hosts/tailscale";
import { type IceMode, type ResolvedIce, resolveIce, type StreamIceMode } from "../stream/ice";
import {
	locateStreamPublisher,
	type PublisherError,
	type PublisherLocation,
	publisherArgv,
	publisherEnv,
} from "../stream/publisher";
import type { PublisherProcess } from "../stream/relay";
import { joinViewers, MAX_VIEWERS, type ViewerProcess, viewersDir } from "../stream/viewers";
import { currentBuild } from "../update/build-info";
import { importDirFor } from "./doctor-helper";
import { LEASE_CHECK_MS, type LeaseWatch, leasedDevice, leaseWatch, viewPicked } from "./driver-serve";

/** The device's `stream.*` and whatever must be closed after it (the iOS helper client). */
export type OpenedStream = { service: StreamService; close(): Promise<void> };

/** What `__device-stream` reaches the outside world through; tests inject every one. */
export type DeviceStreamDeps = {
	/** the leased device's driver, for live touch (default: the one `warden ui` uses, `uiDriver`) */
	openDriver?: (ctx: CommandContext, device: UiDevice) => Promise<Result<Driver, string>>;
	/** the device's `stream.*` (default: iOS the resident `warden-simd`; Android `warden-emud` / `screenrecord`) */
	openStream?: (ctx: CommandContext, device: UiDevice) => Promise<Result<OpenedStream, DriverError>>;
	locatePublisher?: (ctx: CommandContext) => Result<PublisherLocation, PublisherError>;
	spawnPublisher?: (argv: readonly string[], env: Record<string, string>) => PublisherProcess;
	/** the caller's signalling (default: this process's stdin) */
	input?: () => ReadableStream<Uint8Array>;
	/** our stdout (default: flushed per line) */
	write?: (bytes: Uint8Array) => void;
	/** how the viewer's Tools panel opens condition ports and spawns an Android route ticker (default: real) */
	conditions?: ConditionsDeps;
	/** `stream.ice` of the nearest `warden.config.ts` */
	config?: (ctx: CommandContext) => Promise<IceMode | undefined>;
	/** how often the lease is checked again while the stream runs (default {@link LEASE_CHECK_MS}) */
	leaseCheckMs?: number;
	/** who takes the device's viewer place, and how the others are checked (default: this process) */
	viewers?: ViewerProcess;
};

type Opts = {
	lease?: string;
	ice?: string;
	iceServers?: string;
	iceServersStdin?: true;
	fps?: string;
	check?: true;
	watch?: true;
};

/** The `--ice-servers-stdin` config line's servers, as JSON, or why the line is not one (never quoting it). */
function configServers(line: Uint8Array | undefined): Result<string, string> {
	const refused = { success: false as const, error: 'the first stdin line must be {"t":"config","iceServers":[…]}' };
	if (line === undefined) return refused;
	try {
		const parsed: unknown = JSON.parse(new TextDecoder().decode(line));
		if (typeof parsed !== "object" || parsed === null || Reflect.get(parsed, "t") !== "config") return refused;
		const servers: unknown = Reflect.get(parsed, "iceServers");
		return Array.isArray(servers) ? ok(JSON.stringify(servers)) : refused;
	} catch {
		return refused;
	}
}

/** The stream after its first line, and that line (`--ice-servers-stdin`). */
async function splitFirstLine(
	input: ReadableStream<Uint8Array>
): Promise<{ first: Uint8Array | undefined; rest: ReadableStream<Uint8Array> }> {
	const { lines } = await import("../stream/relay");
	const it = lines(input)[Symbol.asyncIterator]();
	const head = await it.next();
	const rest = new ReadableStream<Uint8Array>({
		pull: async (controller) => {
			const next = await it.next();
			if (next.done) controller.close();
			else controller.enqueue(next.value);
		},
		cancel: async () => {
			await it.return?.(undefined);
		},
	});
	return { first: head.done ? undefined : head.value, rest };
}

type ErrorCode = "USAGE" | "LEASE" | "UNSUPPORTED" | "VIEWERS" | "SOURCE";

const SCOPE = "__device-stream";
/** exit codes: 0 ended · 1 the stream or the publisher failed · 2 usage, unsupported, the lease, or no viewer place left · 3 no driver */
const EXIT_FAILED = 1;
const EXIT_REFUSED = 2;
const EXIT_ENGINE = 3;

function stdoutWrite(): (bytes: Uint8Array) => void {
	const writer = Bun.stdout.writer();
	return (bytes) => {
		writer.write(bytes);
		writer.flush();
	};
}

async function defaultOpenDriver(ctx: CommandContext, device: UiDevice): Promise<Result<Driver, string>> {
	const { uiDriver } = await import("../agent-ui/ui-driver");
	const opened = await uiDriver(ctx, device);
	return opened.success ? ok(opened.data) : { success: false, error: opened.error.message };
}

/**
 * iOS: a second client on the device's resident `warden-simd` (the driver open started it), whose `stream.*` belongs
 * to that client alone: other viewers have their own. Android: the in-process stream service `__android-host` also serves.
 */
async function defaultOpenStream(ctx: CommandContext, device: UiDevice): Promise<Result<OpenedStream, DriverError>> {
	if (device.platform === "android") {
		const { defaultOpenStream: androidStream } = await import("./android-host");
		return ok({ service: androidStream(ctx, device.udid), close: async () => undefined });
	}
	const { readState } = await import("../agent-ui/state");
	const { socketPathFor } = await import("../agent-ui/helper");
	const { connectSimd } = await import("@delacour/warden-e2e/driver/ios/simd-client");
	const { iosStreamService } = await import("@delacour/warden-e2e/driver/ios/stream/ios-stream");
	const socketPath = readState(ctx, device.udid).helper?.socket ?? socketPathFor(ctx, device.udid);
	const client = await connectSimd({ socketPath });
	if (!client.success) return client;
	return ok({ service: iosStreamService(client.data), close: () => client.data.close() });
}

function defaultLocatePublisher(ctx: CommandContext): Result<PublisherLocation, PublisherError> {
	return locateStreamPublisher({
		env: ctx.env,
		exists: existsSync,
		platform: ctx.os ?? process.platform,
		arch: process.arch,
		execPath: process.execPath,
		wardenHome: wardenHome(ctx.env),
		version: currentBuild().version,
		realpath: realpathSync,
		helper: () => {
			const helper = locateHelper({
				env: ctx.env,
				execPath: process.execPath,
				importDir: importDirFor(currentBuild()),
				wardenHome: wardenHome(ctx.env),
				version: currentBuild().version,
				exists: existsSync,
				realpath: realpathSync,
			});
			return helper.success ? helper.data.path : undefined;
		},
	});
}

function defaultSpawnPublisher(argv: readonly string[], env: Record<string, string>): PublisherProcess {
	const child = Bun.spawn([...argv], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env });
	return {
		stdin: { write: (chunk) => child.stdin.write(chunk), end: () => child.stdin.end() },
		stdout: child.stdout,
		exited: child.exited,
		kill: () => child.kill(),
	};
}

async function defaultConfig(ctx: CommandContext): Promise<IceMode | undefined> {
	const { findWardenConfig } = await import("@delacour/warden-core/builds/config");
	const found = findWardenConfig(ctx.cwd, undefined, ctx.env);
	return found.success ? found.data?.config.stream?.ice : undefined;
}

/** `--fps`: an integer 1-60 (default 60). */
function parseFps(raw: string | undefined): number | undefined {
	if (raw === undefined) return 60;
	const fps = Number(raw);
	return Number.isInteger(fps) && fps >= 1 && fps <= 60 ? fps : undefined;
}

type RelayRun = Omit<Parameters<typeof relay>[2], "service">;

/** Open the device's stream service, relay, and close the service's client whatever happens. */
async function withStream(ctx: CommandContext, deps: DeviceStreamDeps, run: RelayRun): Promise<number> {
	const opened = await (deps.openStream ?? defaultOpenStream)(ctx, run.device);
	if (!opened.success) {
		return opened.error.code === "E_UNSUPPORTED"
			? run.fail("UNSUPPORTED", opened.error.message, EXIT_REFUSED)
			: run.fail("SOURCE", opened.error.message, EXIT_FAILED);
	}
	try {
		return await relay(ctx, deps, { ...run, service: opened.data.service });
	} finally {
		await opened.data.close().catch(() => undefined);
	}
}

/** `--check`: the publisher this host would run, as one line. */
function checkLine(write: (bytes: Uint8Array) => void, located: PublisherLocation): number {
	const line = JSON.stringify({ t: "check", publisher: located.path, source: located.source });
	write(new TextEncoder().encode(`${line}\n`));
	return 0;
}

/**
 * The caller's ICE policy. On a direct channel of a Tailscale-only runner (`tailnet`) nothing the caller, the env or the
 * config says about ICE counts: no STUN, no TURN, media on the tailnet address only.
 */
async function icePolicy(
	ctx: CommandContext,
	deps: DeviceStreamDeps,
	opts: Opts,
	stdinServers: string | undefined
): Promise<Result<ResolvedIce, string>> {
	const tailnet = ctx.env[STREAM_TAILNET_ENV];
	if (tailnet !== undefined) {
		return isTailnetIp(tailnet)
			? ok({ mode: "lan", servers: [] })
			: { success: false, error: `${STREAM_TAILNET_ENV} is not a tailnet address` };
	}
	const config = await (deps.config ?? defaultConfig)(ctx).catch(() => undefined);
	const ice = resolveIce({
		...(opts.ice !== undefined ? { flag: opts.ice } : {}),
		...(stdinServers !== undefined
			? { servers: stdinServers, serversFrom: "the stdin config line" }
			: opts.iceServers !== undefined
				? { servers: opts.iceServers }
				: {}),
		env: ctx.env,
		...(config !== undefined ? { config } : {}),
	});
	return ice.success ? ice : { success: false, error: ice.error.message };
}

/** The ICE policy, the lease and the frame rate, or the USAGE message. */
async function parseArgs(
	ctx: CommandContext,
	deps: DeviceStreamDeps,
	opts: Opts,
	stdinServers: string | undefined
): Promise<Result<{ ice: ResolvedIce; lease: string; fps: number }, string>> {
	const ice = await icePolicy(ctx, deps, opts, stdinServers);
	if (!ice.success) return ice;
	if (opts.lease === undefined) return { success: false, error: "--lease <id> is required" };
	const fps = parseFps(opts.fps);
	if (fps === undefined) return { success: false, error: `--fps must be an integer 1-60, got ${opts.fps}` };
	return ok({ ice: ice.data, lease: opts.lease, fps });
}

/** The caller's signalling, past the `--ice-servers-stdin` config line when there is one (its servers as JSON). */
async function readSignalling(
	input: ReadableStream<Uint8Array>,
	configFirst: boolean
): Promise<Result<{ input: ReadableStream<Uint8Array>; stdinServers?: string }, string>> {
	if (!configFirst) return ok({ input });
	const split = await splitFirstLine(input);
	const servers = configServers(split.first);
	return servers.success ? ok({ input: split.rest, stdinServers: servers.data }) : servers;
}

/**
 * Run `use` with a signal that aborts on any of {@link STOP_SIGNALS}, then close the driver. `on`, not `once`, and until
 * the driver closed: a second signal (the uplink sends two when a laptop drops) must not kill this mid-cleanup.
 */
async function withStopSignals(driver: Driver, use: (signal: AbortSignal) => Promise<number>): Promise<number> {
	const abort = new AbortController();
	const stop = () => abort.abort();
	for (const signal of STOP_SIGNALS) process.on(signal, stop);
	try {
		return await use(abort.signal);
	} finally {
		await driver.close().catch(() => undefined);
		for (const signal of STOP_SIGNALS) process.off(signal, stop);
	}
}

/** Why device lease `id` is gone, no longer the caller's, or being released; undefined while it lives on. */
function leaseLost(ctx: CommandContext, id: string): string | undefined {
	const device = leasedDevice(ctx, id);
	if (!device.success) return device.error;
	return leaseEnding(ctx.store(), id, ctx.now()) ? `lease ${id} is being released` : undefined;
}

/** How long a full device is waited on, and how often it is asked. */
const PLACE_WAIT_MS = 5_000;
const PLACE_POLL_MS = 250;

/**
 * A viewer place, waiting up to {@link PLACE_WAIT_MS} for one: a second `warden view` on one machine takes the first one's window
 * over, which then gives its place up. No place is held while waiting, so two waiters cannot keep each other out.
 */
async function waitForPlace(ctx: CommandContext, udid: string, deps: DeviceStreamDeps) {
	const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
	const dir = viewersDir(ctx, udid);
	let place = joinViewers(dir, deps.viewers);
	for (let waited = 0; !place.success && waited < PLACE_WAIT_MS; waited += PLACE_POLL_MS) {
		await sleep(PLACE_POLL_MS);
		place = joinViewers(dir, deps.viewers);
	}
	return place;
}

async function deviceStream(ctx: CommandContext, deps: DeviceStreamDeps, opts: Opts): Promise<number> {
	const write = deps.write ?? stdoutWrite();
	const fail = (code: ErrorCode, message: string, exit: number): number => {
		write(new TextEncoder().encode(`${JSON.stringify({ t: "error", code, message })}\n`));
		ctx.err(`warden ${SCOPE}: ${message}`);
		return exit;
	};

	const locate = () => (deps.locatePublisher ?? defaultLocatePublisher)(ctx);
	if (opts.check) {
		const located = locate();
		return located.success ? checkLine(write, located.data) : fail("UNSUPPORTED", located.error.message, EXIT_REFUSED);
	}

	const signalling = await readSignalling(deps.input?.() ?? Bun.stdin.stream(), opts.iceServersStdin === true);
	if (!signalling.success) return fail("USAGE", signalling.error, EXIT_REFUSED);
	const { input, stdinServers } = signalling.data;
	const args = await parseArgs(ctx, deps, opts, stdinServers);
	if (!args.success) return fail("USAGE", args.error, EXIT_REFUSED);
	const { ice, lease, fps } = args.data;

	const device = leasedDevice(ctx, lease, { anyOwner: viewPicked(ctx, lease) });
	if (!device.success) return fail("LEASE", device.error, EXIT_REFUSED);
	if (device.data.platform === "ios" && isPhysicalIosId(device.data.udid)) {
		return fail(
			"UNSUPPORTED",
			`${device.data.udid} is a physical iPhone: live streaming is simulators only`,
			EXIT_REFUSED
		);
	}
	const publisher = locate();
	if (!publisher.success) return fail("UNSUPPORTED", publisher.error.message, EXIT_REFUSED);

	const place = await waitForPlace(ctx, device.data.udid, deps);
	if (!place.success) {
		const message = `${MAX_VIEWERS} viewers are already watching ${device.data.udid} (the most at once): close one first`;
		return fail("VIEWERS", message, EXIT_REFUSED);
	}
	try {
		const driver = await (deps.openDriver ?? defaultOpenDriver)(ctx, device.data);
		if (!driver.success) return fail("SOURCE", `cannot open ${device.data.udid}: ${driver.error}`, EXIT_ENGINE);
		return await withStopSignals(driver.data, (signal) =>
			withStream(ctx, deps, {
				// the lease `warden view` picked on this machine is another owner's by design: the view's to end
				...(viewPicked(ctx, lease) ? {} : { lease: leaseWatch(ctx, lease), leaseLost: () => leaseLost(ctx, lease) }),
				leaseId: lease,
				device: device.data,
				driver: driver.data,
				publisher: publisher.data.path,
				mode: ice.mode,
				servers: ice.servers,
				fps,
				write,
				fail,
				input,
				watch: opts.watch === true,
				signal,
			})
		);
	} finally {
		place.data.leave();
	}
}

/** The device's screenshot at native resolution as PNG bytes: the driver's own bytes, or the file it wrote. */
async function screenshotPng(driver: Driver): DriverResult<Uint8Array> {
	const shot = await driver.screenshot();
	if (!shot.success) return shot;
	if (shot.data.png !== undefined) return ok(shot.data.png);
	if (shot.data.path !== undefined) {
		const file = Bun.file(shot.data.path);
		const bytes = await file.bytes().catch(() => undefined);
		await file.delete().catch(() => undefined);
		if (bytes !== undefined) return ok(bytes);
	}
	return { success: false, error: driverError("E_INTERNAL", "the driver's screenshot had no image") };
}

/**
 * Each ends the relay through its `finally` (`stream.stop()`, driver closed). SIGINT too: Ctrl-C on `warden view` reaches
 * its whole foreground group, this child included, and dying on it would leave the helper encoding and a finger down.
 */
const STOP_SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

/** The Tools panel's handler: `warden ui`'s recorded paths on this stream's lease (`stream/conditions.ts`). */
async function viewerConditions(
	ctx: CommandContext,
	deps: DeviceStreamDeps,
	device: UiDevice,
	driver: Driver,
	line: (message: object) => void,
	log: (line: string) => void
) {
	const { createViewerConditions } = await import("../stream/conditions");
	const { resolveDeps } = await import("../agent-ui/conditions");
	const { defaultUiDeps } = await import("../agent-ui/driver");
	const { DEFAULT_UI_TIMEOUT_MS } = await import("../agent-ui/ui-options");
	const uiDeps = { ...defaultUiDeps, ...(deps.conditions === undefined ? {} : { conditions: deps.conditions }) };
	return createViewerConditions({
		ctx,
		device,
		driver,
		deps: await resolveDeps(uiDeps),
		env: {
			timeoutMs: DEFAULT_UI_TIMEOUT_MS,
			record: false,
			deps: uiDeps,
			driver: async () => ({ success: true, data: driver }),
		},
		reply: line,
		log,
	});
}

/**
 * Calls `stop` once `lease` is no longer held. Video leaves through the publisher, not through this process, so the
 * lease is asked every `everyMs` as well as before each input frame (`stillHeld`). No lease = never stops.
 */
function leaseGuard(lease: LeaseWatch | undefined, stop: () => void, everyMs: number) {
	const stillHeld = (): boolean => {
		if (lease === undefined || lease.held()) return true;
		stop();
		return false;
	};
	const timer = lease === undefined ? undefined : setInterval(stillHeld, everyMs);
	return { stillHeld, dispose: () => clearInterval(timer) };
}

/** Tells the viewer's close prompt when shutting the device down would leave it on, and why, or delete it. */
function sayWhatShutDownDoes(ctx: CommandContext, leaseId: string, line: (message: object) => void): void {
	const lease = ctx.store().getLease(leaseId);
	if (lease === undefined) return;
	const reason = keepRunningReason(ctx, lease);
	if (reason !== undefined) line({ t: "stays-running", reason });
	else if (deletedOnShutdown(ctx, lease)) line({ t: "shutdown-deletes" });
}

async function relay(
	ctx: CommandContext,
	deps: DeviceStreamDeps,
	run: {
		leaseId: string;
		device: UiDevice;
		driver: Driver;
		service: StreamService;
		publisher: string;
		mode: StreamIceMode;
		servers: Parameters<typeof publisherEnv>[1];
		fps: number;
		write: (bytes: Uint8Array) => void;
		fail: (code: ErrorCode, message: string, exit: number) => number;
		input: ReadableStream<Uint8Array>;
		watch: boolean;
		/** the caller's lease, checked again as the stream runs; absent = not checked */
		lease?: LeaseWatch;
		/** why that lease is no longer the caller's, or is about to end; read from the store each time */
		leaseLost?: () => string | undefined;
		/** aborted by a {@link STOP_SIGNALS} signal */
		signal: AbortSignal;
	}
): Promise<number> {
	const line = (message: object) => run.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
	const log = (line: string) => ctx.err(`warden ${SCOPE}: ${line}`);
	const { openDeviceStream } = await import("@delacour/warden-e2e/driver/device-stream");
	const stream = await openDeviceStream(run.device.platform, run.service, { fps: run.fps });
	if (!stream.success) {
		return stream.error.code === "E_UNSUPPORTED"
			? run.fail("UNSUPPORTED", stream.error.message, EXIT_REFUSED)
			: run.fail("SOURCE", stream.error.message, EXIT_FAILED);
	}
	const { canLiveTouch } = await import("@delacour/warden-e2e/driver/live-touch");
	const { liveInput, touchScreenOf } = await import("../stream/input");
	const { relayStream } = await import("../stream/relay");
	const { tailnetOnly } = await import("../stream/tailnet-only");
	sayWhatShutDownDoes(ctx, run.leaseId, line);
	const health = await run.driver.health();
	const screen = health.success
		? touchScreenOf(run.device.platform, health.data.screen)
		: touchScreenOf(run.device.platform, { width: 1, height: 1, scale: 1 });
	if (health.success) line({ t: "screen", platform: run.device.platform, width: screen.width, height: screen.height });
	else log(`cannot read the screen size (${health.error.message}); input is off`);
	const input = liveInput({
		driver: {
			pressButton: (button) => run.driver.pressButton(button),
			openUrl: (url) => run.driver.app.openUrl(url),
			typeText: (text) => run.driver.typeText(text),
			key: (key) => run.driver.key(key),
			location: (op) => run.driver.location(op),
			orientation: (set) => run.driver.orientation(set),
		},
		live: health.success && canLiveTouch(run.driver) ? run.driver : undefined,
		screen,
		log,
		conditions: await viewerConditions(ctx, deps, run.device, run.driver, line, log),
		refuse: (type, message) => line({ t: "input-error", type, message }),
		screenshot: () => screenshotPng(run.driver),
		reply: line,
		watch: run.watch,
	});
	// stopped while the stream was being set up: nobody is left to watch it
	if (run.signal.aborted) {
		await stream.data.stop();
		return 0;
	}
	const spawn = deps.spawnPublisher ?? defaultSpawnPublisher;
	const tailnet = ctx.env[STREAM_TAILNET_ENV];
	const argv = publisherArgv(run.publisher, stream.data.auSocket, run.mode, tailnet);
	let publisher: PublisherProcess;
	try {
		publisher = spawn(argv, publisherEnv(ctx.env, run.servers));
	} catch (error) {
		await stream.data.stop();
		return run.fail(
			"SOURCE",
			`cannot start ${run.publisher}: ${error instanceof Error ? error.message : "spawn failed"}`,
			EXIT_FAILED
		);
	}
	// the lease check ends the relay the way a stop signal does
	const abort = new AbortController();
	const stop = () => abort.abort();
	run.signal.addEventListener("abort", stop, { once: true });
	const guard = leaseGuard(run.lease, stop, deps.leaseCheckMs ?? LEASE_CHECK_MS);
	try {
		const code = await relayStream({
			input: run.input,
			write: run.write,
			...(tailnet !== undefined ? { filter: tailnetOnly } : {}),
			publisher,
			stream: stream.data,
			onInput: async (data) => {
				if (guard.stillHeld()) await input.apply(data);
			},
			onEnd: () => input.end(),
			log,
			signal: abort.signal,
		});
		// asked afresh: a release stops the device, and so this stream, before it ends the lease
		const lost = run.leaseLost?.();
		return lost === undefined ? code : run.fail("LEASE", `${lost}: the stream is closed`, EXIT_REFUSED);
	} finally {
		guard.dispose();
		run.signal.removeEventListener("abort", stop);
	}
}

/**
 * `warden __device-stream --lease <id> [--ice auto|lan] [--ice-servers <json> | --ice-servers-stdin] [--watch]
 * [--fps 60]`: live video of the caller's leased device (or the one `warden view` picked, `VIEW_LEASE_ENV`) over WebRTC. Starts the device's `stream.*`, runs
 * `warden-stream` on its socket and relays the publisher's NDJSON signalling on stdin / stdout
 * (`crates/warden-stream/AGENTS.md`), except data channel `input` (touch as live touch, the other viewer frames as
 * driver calls, anything else refused as an `{"t":"input-error","type","message"}` line; `--watch` refuses all but `screenshot`, which
 * answers with the native-resolution PNG as `{"t":"screenshot","id","seq","last","data"}` base64 lines) and
 * `keyframe-request` (also sent to the encoder). It adds one `{"t":"screen","platform","width","height"}` line (device
 * points) once the device answers, and `{"t":"stays-running","reason"}` when shutting the device down on release would
 * leave it on (`keepRunningReason`), or `{"t":"shutdown-deletes"}` when it would also delete it (`deletedOnShutdown`), for
 * the viewer's close prompt. `--ice-servers-stdin`: the first stdin line is `{"t":"config","iceServers":[…]}`,
 * so BYO TURN credentials never reach argv. Run by `warden view` (`viewer/view-live.ts`): here for a local lease, on
 * the host over `ssh` for a host lease. A refusal is one `{"t":"error","code"}` line. The caller's own lease is checked
 * again every second and before each input frame: once it is released, expired or another owner's the stream stops
 * with a `LEASE` error line, exit 2 (the lease `warden view` picked on this machine is not re-checked).
 * Up to `MAX_VIEWERS` run at once on one device (`stream/viewers.ts`), each with its own encoder; one more waits 5 s for
 * a place, then is refused with a `VIEWERS` error line, exit 2.
 * `--check` prints `{"t":"check","publisher","source"}` (what `warden host doctor` asks). Exit 0 ended · 1 the stream
 * or the publisher failed · 2 usage (`--ice turn` needs warden cloud), unsupported, or the lease · 3 no driver.
 */
export function createDeviceStreamCommand(deps: DeviceStreamDeps = {}) {
	return defineCommand({
		name: "__device-stream",
		summary: "stream a leased device live over WebRTC, signalling on stdin/stdout (internal)",
		hidden: true,
		register: (cmd, ctx, done) => {
			cmd
				.option("--lease <id>")
				.option("--ice <mode>", "auto | lan | turn (relay only; needs TURN servers)")
				.option("--ice-servers <json>", "BYO iceServers (TURN); prefer WARDEN_STREAM_ICE_SERVERS")
				.option("--ice-servers-stdin", 'read iceServers from a first stdin line {"t":"config","iceServers":[…]}')
				.option("--watch", "apply no input: every frame comes back as input-error")
				.option("--fps <n>", "frame rate cap, 1-60 (default 60)")
				.option("--check", "print the publisher this host would run, then exit")
				.action(async (opts) => done(await deviceStream(ctx, deps, opts)));
		},
	});
}

export const deviceStreamCommand = createDeviceStreamCommand();
