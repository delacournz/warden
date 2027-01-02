import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { Option } from "@commander-js/extra-typings";
import type { InstallMode } from "@delacour/warden-core/builds/app-option.schema";
import { appChoices, bundleIdFor, type Project } from "@delacour/warden-core/builds/config";
import type { ProjectContext } from "@delacour/warden-core/builds/ensure";
import { withDeviceBundleId } from "@delacour/warden-core/builds/kinds";
import { overlayDirFor, overlayDirUnlessRepoConfig } from "@delacour/warden-core/builds/overlay";
import {
	DEFAULT_METRO_PORT_SPEC,
	DEFAULT_METRO_READY_TIMEOUT,
	DEFAULT_READY_TIMEOUT_MS,
} from "@delacour/warden-core/config.defaults";
import { parseDuration } from "@delacour/warden-core/duration";
import { bunExec } from "@delacour/warden-core/exec";
import { readGitFacts, readGitFactsSync } from "@delacour/warden-core/git-facts";
import { isPortFree } from "@delacour/warden-core/ports";
import type { DeviceProvider } from "@delacour/warden-core/providers/provider.types";
import { PRIORITY } from "@delacour/warden-core/queue";
import { adbShellArgv } from "@delacour/warden-core/shell-words";
import { devKeepsSim } from "@delacour/warden-core/shutdown-policy";
import { wardenHome } from "@delacour/warden-core/store";
import type { Lease, Owner, Platform } from "@delacour/warden-core/types";
import { isPhysicalDevice, isPhysicalIosId } from "@delacour/warden-core/types";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";
import { stopHelperAfter } from "../agent-ui/stop-helper-after";
import { maybeAutoGc } from "../autogc";
import {
	type ClaimFlags,
	type ClaimFlagValues,
	isPhysicalClaim,
	parseClaimFlags,
	parsePlatform,
	resolveOwner,
	withClaimOptions,
} from "../claim-flags";
import { type Command, defineCommand } from "../command";
import type { CommandContext } from "../context";
import type { DevJson } from "../contracts/dev.schema";
import { SCHEMA_VERSIONS } from "../contracts/versions";
import type { Broker, BrokerOptions } from "../dev-broker/broker";
import type { BrokerResult } from "../dev-broker/broker.types";
import {
	controlSocketPath,
	type DevControlResponse,
	type DevFeature,
	type DevFeatures,
	serveDevControl,
} from "../dev-control";
import { removeDevSession, updateDevSession, writeDevSession } from "../dev-session";
import { parseHudInterval } from "../dev-tui/hud";
import { releaseDevices } from "../device-lease";
import { shutdownReleasedDevices } from "../device-shutdown";
import { missingPackages } from "../expo-app";
import { installModeOption, legacyCleanOption, parseInstallFlags } from "../install-flags";
import { defaultLeaseHealthDeps } from "../lease-health";
import {
	childEnv,
	claimAll,
	claimRunPorts,
	exitCodeOf,
	FORWARDED_SIGNALS,
	holdLeases,
	INTERRUPTED,
	intervalEvery,
	type LeaseSessionDeps,
	processOnSignal,
	type RunEnsureApp,
	setHeadlessEnv,
	splitCommand,
} from "../lease-session";
import {
	adbReverseArgv,
	bareAppLaunchArgvs,
	DEV_CLIENT_ARGS,
	devClientLaunchArgs,
	devClientLaunchArgv,
	launchMetro,
	type Metro,
	type MetroLaunchHandle,
	type MetroOwner,
	type MetroProc,
	metroOwner,
	metroUrl,
	phoneLaunchArgv,
	resolveExpoBin,
	resolveNodeBin,
} from "../metro";
import { loadMetroMask, stdoutIsTty } from "../metro-mask";
import { safeWriter, spawnTee } from "../metro-tee";
import { heading, note, reportError, warn } from "../output";
import { projectContextFor } from "../project-context";
import { providerFor } from "../providers";
import { revealSimWindow } from "../sim-windows";
import { withSpinner } from "../spinner-context";
import type { Spinner } from "../ui";
import { currentBuild } from "../update/build-info";
import { defaultAppDeps, type EnsureOptions, ensureAppFor, projectStart } from "./app";
import { registerDevControl } from "./dev-control";
import { registerDevLogs } from "./dev-logs-register";
import { type DevOverlay, diagnoseDev, offerDevSetup } from "./dev-setup";
import type { DevActionHost, DevTaskHandle, DevUi } from "./dev-ui";
import { plainDevUi } from "./dev-ui.plain";

/** Default label on the leases `warden dev` takes (`--label` overrides it). */
const DEV_LEASE_LABEL = "warden dev";

/** Metro port range `warden dev` leases from. */
export const DEV_PORT_SPEC = DEFAULT_METRO_PORT_SPEC;
/** How long to wait for Metro's `/status` before giving up. */
export const DEV_READY_TIMEOUT = DEFAULT_METRO_READY_TIMEOUT;

/**
 * Where Metro's output goes: the user's terminal, stderr (`--json`), a PTY whose raw bytes the ui renders, or pipes
 * passed on to stdout / stderr, masked line by line with `mask`, with an unmasked copy to `onData` (`--host` records it).
 */
export type DevSpawnOutput =
	| "inherit"
	| "stderr"
	| { kind: "pty"; cols: number; rows: number; onData(chunk: Uint8Array): void }
	| { kind: "tee"; to: "stdout" | "stderr"; mask?: (text: string) => string; onData(chunk: Uint8Array): void };

/** Side effects of `warden dev`, injectable for tests. */
export type DevDeps = Omit<LeaseSessionDeps, "ensureApp"> & {
	/** Metro on the user's terminal; `stdout: "stderr"` keeps stdout clean for `--json`; `{ kind: "pty" }` runs it in a PTY */
	spawn: (cmd: string[], env: Record<string, string | undefined>, cwd: string, stdout: DevSpawnOutput) => MetroProc;
	/** who serves the Metro port (must be this project root before the dev client is opened) */
	probe: (port: number, projectRoot: string) => Promise<MetroOwner>;
	sleep: (ms: number) => Promise<void>;
	ensureApp: RunEnsureApp;
	/** the project's own `expo` bin to run directly (default: `bunx expo`) */
	expoBin?: (projectRoot: string) => string | undefined;
	/** a bare app's own `react-native` bin to run directly (default: `npx react-native`) */
	reactNativeBin?: (projectRoot: string) => string | undefined;
	/** test seam: the ui to run with (default: `selectDevUi`) */
	selectUi?: (ctx: CommandContext, opts: DevUiOpts) => DevUi;
	/** test seam: how the dashboard module is loaded (default: a lazy `import("../dev-tui/tui")`) */
	loadTui?: LoadTui;
	/** the devtools broker for the session (unset = none, as in tests) */
	startBroker?: (options: BrokerOptions) => Promise<BrokerResult<Broker>>;
	/** the address a physical iPhone reaches this Mac's Metro on (default: `devLanHost` over the live interfaces) */
	lanHost?: () => string | undefined;
	/** stdout is a terminal (default `process.stdout.isTTY`); `ctx.ui.interactive` is about stdin and stderr */
	stdoutTty?: boolean;
};

/** The dashboard module; imported only on the TUI path so no other command pays for it (nor for xterm). */
type LoadTui = () => Promise<{
	createDevTui: (deps: { ctx: CommandContext; hud: DevUiOpts["hud"] }) => DevUi;
}>;

type DevOpts = ClaimFlagValues & {
	udid?: string;
	lease?: string;
	port: string;
	project?: string;
	bundleId?: string;
	variant?: string;
	scheme?: string;
	readyTimeout: string;
	eas: boolean;
	build: boolean;
	installMode?: InstallMode;
	resetKeychain?: true;
	clean?: true;
	/** `--json`: one line `{ udid, port, metroUrl, leaseIds, source }` on stdout once Metro is ready */
	json?: true;
	/** `--show-secrets`: Metro's output as it is where it would be masked (`--json`, stdout not a terminal) */
	showSecrets?: true;
	/** false = `--no-tui` */
	tui?: boolean;
	/** false = `--no-open` */
	open: boolean;
	/** `--hud`: start the perf HUD sampler with the TUI (default off; `h` / `warden dev enable hud` later) */
	hud?: boolean;
	/** `--devtools`: start the CDP devtools broker with the session (default off; `warden dev enable devtools` later) */
	devtools?: boolean;
	/** `--hud-interval`: how often the HUD samples the dev client (min 200ms) */
	hudInterval: string;
	/** false = `--no-shutdown`: leave the sim dev leased booted when dev ends */
	shutdown: boolean;
	/** `--host <name>`: the device is on that warden host; Metro stays here (`dev-host.ts`) */
	host?: string;
	/** `--keychain-acl` / `--no-keychain-acl`: the iOS simulator's Keychain ACL shim on / off (undefined: as the device has it) */
	keychainAcl?: boolean;
};

/** What `selectDevUi` reads from the options; `hud` is validated (the interval is at least 200 ms). */
export type DevUiOpts = Pick<DevOpts, "json" | "tui"> & { hud: { enabled: boolean; intervalMs: number } };

/** The dev-client deep link that points `scheme`'s app at the Metro on `port` (on `host`: a phone needs the Mac's LAN address). */
export function devClientUrl(scheme: string, port: number, host = "127.0.0.1"): string {
	return `${scheme}://expo-development-client/?url=${encodeURIComponent(`http://${host}:${port}`)}`;
}

/** One `os.networkInterfaces()` address, as much of it as `devLanHost` reads. */
type NetAddress = { address: string; family: string | number; internal: boolean };

/**
 * The address a physical iPhone reaches Metro on: `REACT_NATIVE_PACKAGER_HOSTNAME` (Expo's own override), else this Mac's
 * first external IPv4, `en0` then other `en*` first (Wi-Fi / the LAN a phone shares; VPN tunnels and VM bridges last); link-local and IPv6 are skipped. Undefined = none.
 */
export function devLanHost(
	env: Record<string, string | undefined>,
	nets: Record<string, readonly NetAddress[] | undefined>
): string | undefined {
	const named = env.REACT_NATIVE_PACKAGER_HOSTNAME?.trim();
	if (named) return named;
	// en0 first, then the other en* (Ethernet, USB adapters), then the rest (VPN tunnels, VM bridges)
	const rank = (name: string) => (name === "en0" ? 0 : name.startsWith("en") ? 1 : 2);
	const names = Object.keys(nets).sort((a, b) => rank(a) - rank(b));
	for (const name of names)
		for (const a of nets[name] ?? [])
			if ((a.family === "IPv4" || a.family === 4) && !a.internal && !a.address.startsWith("169.254.")) return a.address;
	return undefined;
}

/** `deps.lanHost`, else the live interfaces. */
const lanHostOf = (ctx: CommandContext, deps: DevDeps): string | undefined =>
	deps.lanHost ? deps.lanHost() : devLanHost(ctx.env, networkInterfaces());

/** Why a phone's dev client can't be pointed at Metro: no address it can reach. */
const NO_LAN_HOST =
	"a physical device can't reach Metro on 127.0.0.1 and this Mac has no LAN address: connect to the phone's network or set REACT_NATIVE_PACKAGER_HOSTNAME";

/** The claim flags of `dev`'s own claim (one device, labelled, high priority); only an explicit --headless counts. */
function devClaimFlags(platform: Platform, opts: DevOpts): Result<ClaimFlags> {
	return parseClaimFlags(
		platform,
		{ ...opts, headless: opts.headless === true, label: opts.label ?? DEV_LEASE_LABEL },
		undefined,
		undefined,
		PRIORITY.high
	);
}

/**
 * What a physical device installs: on an iPhone the signed `dev` device build (a `--variant` is a simulator build, so
 * one asked for is an error); an Android phone runs the same APK as an emulator, so only `physical` (its ABI check) is added.
 */
function phoneEnsure(app: EnsureOptions, platform: Platform): Result<EnsureOptions> {
	if (platform !== "ios") return ok({ ...app, physical: true });
	if (app.variant !== undefined && app.variantOptional !== true)
		return err("--variant builds are simulator builds: a physical iPhone runs the project's dev device build");
	const { variant: _variant, variantOptional: _optional, ...rest } = app;
	return ok({ ...rest, kind: "dev", physical: true });
}

/** `value[key]` of a (non-array) object, else undefined. Hand-written checks keep zod off `dev`'s start path (15-2). */
function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null && !Array.isArray(value) && key in value
		? (value as Record<string, unknown>)[key]
		: undefined;
}

/** `value.slug` when it is a non-empty string. */
function slugOf(value: unknown): string | undefined {
	const slug = field(value, "slug");
	return typeof slug === "string" && slug.length > 0 ? slug : undefined;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * A URL scheme: a letter, then letters, digits, `+`, `.` or `-` (RFC 3986), plus `_`: an Expo slug may hold one, and
 * Android registers the `exp+<slug>` scheme as written.
 */
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+._-]*$/;

/** `scheme` when it is a URL scheme, else an error naming `source` (`--scheme`, the app slug). */
export function urlScheme(scheme: string, source: string): Result<string> {
	return URL_SCHEME.test(scheme)
		? ok(scheme)
		: err(
				`"${scheme}" (from ${source}) is not a URL scheme: a letter, then letters, digits, "+", ".", "-" or "_" — pass --scheme <scheme>`
			);
}

/** `--scheme`, else `exp+<slug>` (the scheme expo-dev-client registers) from app.json, the resolved app config, or `expo config`. */
export async function devScheme(
	ctx: CommandContext,
	context: ProjectContext,
	override: string | undefined
): AsyncResult<string> {
	if (override !== undefined) return urlScheme(override, "--scheme");
	const fromSlug = (slug: string) => urlScheme(`exp+${slug}`, "the app slug");
	if (context.appConfig?.slug !== undefined) return fromSlug(context.appConfig.slug);
	const { project } = context;
	const appJson = join(project.root, "app.json");
	if (existsSync(appJson)) {
		const slug = slugOf(field(parseJson(readFileSync(appJson, "utf8")), "expo"));
		if (slug !== undefined) return fromSlug(slug);
	}
	const argv = ["bunx", "expo", "config", "--json", "--type", "public"];
	const res = await ctx.exec(argv, { cwd: project.root, env: { EXPO_NO_TELEMETRY: "1" } });
	const slug = slugOf(parseJson(res.stdout));
	return res.exitCode === 0 && slug !== undefined
		? fromSlug(slug)
		: err("could not read the app slug from `expo config` — pass --scheme <scheme>");
}

/** The dev-client scheme, resolved on first ask and then shared: `devScheme` can spend 1-3 s in `expo config`. */
type SchemeOf = () => AsyncResult<string>;

function lazyScheme(ctx: CommandContext, project: ProjectContext, override: string | undefined): SchemeOf {
	let pending: AsyncResult<string> | undefined;
	return () => {
		pending ??= devScheme(ctx, project, override).catch((error: unknown) =>
			err(error instanceof Error ? error.message : String(error))
		);
		return pending;
	};
}

/**
 * A held device (`--udid`, `--lease`, the caller's own device lease) is used as is, so a sim an earlier
 * session left Shut down would get the install and fail ("Unable to lookup in current state: Shutdown").
 * Boot it and wait until it is ready, but only under this owner's lease: a device that isn't ours is
 * never booted, the error says so.
 */
async function bootHeldDevice(
	ctx: CommandContext,
	ui: DevUi,
	owner: Owner,
	platform: Platform,
	deviceId: string
): AsyncResult<void> {
	const provider = providerFor(platform, ctx, owner);
	const inventory = await provider.inventory();
	// only a device known to be off is booted; anything else goes on as before (the install reports it)
	const device = inventory.success ? inventory.data.find((d) => d.id === deviceId) : undefined;
	if (device === undefined || device.state !== "shutdown" || isPhysicalDevice(device)) return ok(undefined);
	const lease = ctx
		.store()
		.listLeasesByOwner(owner)
		.find((l) => l.resource.kind === "device" && l.resource.id === deviceId && !l.endedByReboot);
	if (lease === undefined)
		return err(`${deviceId} is shut down and not leased by this session — boot it, or drop --udid to claim one`);
	// the held path has no claim of its own: the boot is this session's "claim device" row
	const task = ui.task("claim", `boot ${device.name}`);
	await provider.prepareBoot?.(deviceId);
	const ready = await bootAndWait(provider, deviceId);
	if (!ready.success) {
		task.fail(ready.error);
		return err(`booting ${deviceId}: ${ready.error}`);
	}
	// booted for this lease, so it is the owner's to shut down on release
	ctx.store().markBootedByOwner(lease.id);
	await provider.afterReady?.(deviceId);
	task.ok("ready");
	return ok(undefined);
}

/** `bootReady` where the provider has it (iOS `bootstatus -b`), else `boot` + `waitReady`. */
async function bootAndWait(provider: DeviceProvider, deviceId: string): AsyncResult<void> {
	if (provider.bootReady) {
		const r = await provider.bootReady(deviceId, DEFAULT_READY_TIMEOUT_MS);
		return r.kind === "ready" ? ok(undefined) : err(r.error);
	}
	const boot = await provider.boot(deviceId);
	return boot.success ? provider.waitReady(deviceId, DEFAULT_READY_TIMEOUT_MS) : boot;
}

/**
 * `--udid` / `--lease` / the caller's single device lease of `platform`; undefined = claim one. With `--physical` only a
 * phone counts (`--physical --udid` names the phone to claim, see `physicalOpts`): a sim lease of this session is passed over.
 */
function heldDevice(ctx: CommandContext, owner: Owner, platform: Platform, opts: DevOpts): Result<string | undefined> {
	if (opts.udid !== undefined) return ok(opts.udid);
	const store = ctx.store();
	const physical = opts.physical === true;
	if (opts.lease !== undefined) {
		const lease = store.getLease(opts.lease);
		if (lease?.endedByReboot) return err(`lease ${opts.lease} ended when this machine restarted: claim again`);
		const r = lease?.resource;
		if (r?.kind !== "device" || r.platform !== platform) return err(`no ${platform} device lease ${opts.lease}`);
		return physical && r.physical === undefined
			? err(`--physical: lease ${opts.lease} is not a physical device`)
			: ok(r.id);
	}
	const mine = store
		.listLeasesByOwner(owner)
		.flatMap((l) =>
			!l.endedByReboot &&
			l.resource.kind === "device" &&
			l.resource.platform === platform &&
			(!physical || l.resource.physical)
				? [l.resource.id]
				: []
		);
	return ok(mine.length === 1 ? mine[0] : undefined);
}

/** Is the held device a phone: an iPhone UDID, or a device warden knows (lease, else inventory) as physical. */
async function heldIsPhysical(ctx: CommandContext, owner: Owner, platform: Platform, id: string): Promise<boolean> {
	if (platform === "ios") return isPhysicalIosId(id);
	const leased = ctx
		.store()
		.listLeases()
		.find((l) => l.resource.kind === "device" && l.resource.id === id)?.resource;
	if (leased?.kind === "device" && leased.physical !== undefined) return true;
	const inventory = await providerFor(platform, ctx, owner).inventory();
	return inventory.success && inventory.data.some((d) => d.id === id && isPhysicalDevice(d));
}

/**
 * `--physical --udid <id>`: the named phone is claimed (`--udid` on iOS, an adb serial on Android), not used as held.
 * Other options pass through.
 */
function physicalOpts(platform: Platform, opts: DevOpts): DevOpts {
	if (opts.physical !== true || opts.udid === undefined) return opts;
	const { udid, ...rest } = opts;
	return platform === "ios" ? { ...rest, physicalUdid: [udid] } : { ...rest, physicalSerial: [udid] };
}

/** The session's device kind and what is installed on it, decided before the claim or install. */
type SessionDevice = { physical: boolean; ensure: EnsureOptions };

type Session = {
	deviceId: string;
	/** the device's name: from the claim, or warden's device record for a held `--udid`/`--lease` device */
	deviceName: string | undefined;
	/** the ensured dev build: where it came from and its fingerprint */
	app: { source: string; hash: string } | undefined;
	/** what `ensureApp` was asked for on this device (a phone's differs from the request: `phoneEnsure`) */
	ensure: EnsureOptions;
	/** a real phone: never booted, shown, restarted or shut down; its dev client reaches Metro on the LAN */
	physical: boolean;
	port: number;
	leaseIds: string[];
	release: () => Promise<void>;
};

/** What `openSession` needs from `dev()`: start Metro once the port is known, and stop waiting on a signal / dead Metro. */
type EarlyMetro = {
	/** called with the leased port, and the device when it is already known, before the app install; `extraArgs` follow the command's own `expo start` args */
	start: (port: number, deviceId: string | undefined, extraArgs?: readonly string[]) => void;
	aborted: () => boolean;
};

/**
 * Show the leased sim (iOS, not `--headless`, macOS): bring its viewer window to the front, launching
 * the viewer when none runs. Best effort: a viewer that can't be opened is a warning, never a failure.
 */
async function showDevice(
	ctx: CommandContext,
	ui: DevUi,
	platform: Platform,
	deviceId: string,
	headless: boolean
): Promise<void> {
	const task = ui.task("show", "show simulator");
	if (platform === "ios" && isPhysicalIosId(deviceId)) {
		task.ok("physical device");
		return;
	}
	if (platform !== "ios" || headless || process.platform !== "darwin") {
		task.ok(platform !== "ios" ? "not needed" : headless ? "headless" : "skipped");
		return;
	}
	const shown = await revealSimWindow(ctx, deviceId);
	if (shown.success) {
		const viewer = shown.data.viewer === "device-hub" ? "Device Hub" : "Simulator";
		note(ctx, `warden dev: showing ${deviceId} in ${viewer}`);
		task.ok(viewer);
	} else {
		warn(ctx, `warden dev: couldn't show ${deviceId} (${shown.error}); --headless skips this`);
		task.fail(shown.error);
	}
}

/**
 * Shut the session's own devices down while their leases are still held; `shutdownReleasedDevices` closes the
 * viewer windows of the iOS sims that went down (a Device Hub page stays open otherwise, offering "Start").
 * Problems are warnings, never failures.
 */
async function shutdownDevices(ctx: CommandContext, owner: Owner, leases: Lease[]): Promise<void> {
	const outcome = await shutdownReleasedDevices(ctx, leases, owner);
	for (const id of outcome.shutdown) note(ctx, `warden dev: shut down ${id}`);
	for (const line of outcome.notes) warn(ctx, `warden dev: ${line}`);
}

/** The dashboard shows a local build's own output on the task's row; plain output (pipes, agents) keeps only warden's lines. */
function withBuildOutput(ui: DevUi, opts: EnsureOptions, task: DevTaskHandle): EnsureOptions {
	return ui.metro.kind === "pty" ? { ...opts, buildOutput: (line) => task.log(line) } : opts;
}

/** What the ui shows was installed; `claimAll` / `noteInstall` run the install, so its result is read off the way in. */
type InstallTracker = { noteInstall: RunEnsureApp; installed: () => Session["app"] };

/** A `ensureApp` wrapper that puts the install on the dashboard and remembers what was installed. */
function trackInstall(ui: DevUi, deps: DevDeps): InstallTracker {
	let installedApp: Session["app"];
	const noteInstall: RunEnsureApp = async (...args) => {
		const appTask = ui.task("app", "dev build");
		args[4] = withBuildOutput(ui, args[4], appTask);
		const result = await deps.ensureApp(...args);
		if (result.success) {
			installedApp = { source: result.data.source, hash: result.data.hash };
			appTask.ok(`${result.data.source} ${result.data.hash.slice(0, 8)}`);
		} else appTask.fail(result.error);
		return result;
	};
	return { noteInstall, installed: () => installedApp };
}

/** Lease the Metro port (+ a device unless one is held) and ensure the app on the device. */
async function openSession(
	ctx: CommandContext,
	ui: DevUi,
	deps: DevDeps,
	owner: Owner,
	platform: Platform,
	opts: DevOpts,
	app: EnsureOptions,
	early: EarlyMetro
): AsyncResult<Session> {
	const held = heldDevice(ctx, owner, platform, opts);
	if (!held.success) return held;
	const tracker = trackInstall(ui, deps);
	const physical =
		held.data === undefined ? isPhysicalClaim(opts) : await heldIsPhysical(ctx, owner, platform, held.data);
	const ensure = physical ? phoneEnsure(app, platform) : ok(app);
	if (!ensure.success) return ensure;
	const device = { physical, ensure: ensure.data };
	if (held.data === undefined) return openClaimedSession(ctx, ui, deps, owner, platform, opts, device, early, tracker);
	return openHeldSession(ctx, ui, deps, owner, platform, opts, device, early, tracker, held.data);
}

/** No device held: claim one (+ the Metro port) for this session and install the app on it. */
async function openClaimedSession(
	ctx: CommandContext,
	ui: DevUi,
	deps: DevDeps,
	owner: Owner,
	platform: Platform,
	opts: DevOpts,
	device: SessionDevice,
	early: EarlyMetro,
	tracker: InstallTracker
): AsyncResult<Session> {
	const app = device.ensure;
	// the device lease names its holder in `warden ls` and `warden ui`'s busy / sharing messages
	const flags = devClaimFlags(platform, opts);
	if (!flags.success) return flags;
	if (flags.data.request.count !== 1) return err("warden dev runs on one device (drop --count)");
	let showing: Promise<void> | undefined;
	const session = await claimAll(
		ctx,
		{ ...deps, ensureApp: tracker.noteInstall },
		owner,
		{
			flags: flags.data,
			ports: [opts.port],
			app,
			onPorts: (leased) => {
				const first = leased[0]?.port;
				if (first !== undefined) early.start(first, undefined);
			},
			// before the install (minutes): `warden ui` from this session attaches to the device instead of `device_busy`,
			// and the person sees the sim come up
			onLeased: (outcome) => {
				ctx.store().markShared(outcome.claimed.map((c) => c.lease.id));
				const first = outcome.claimed[0]?.device.id;
				if (first !== undefined) showing = showDevice(ctx, ui, platform, first, opts.headless === true);
			},
			aborted: early.aborted,
		},
		"dev"
	);
	await showing;
	if (!session.success) return session;
	const { outcome, ports, leaseIds } = session.data;
	// dev's sim keeps its installs and logins across sessions: never deleted as ephemeral (WARDEN_EPHEMERAL_DEV=1 opts in)
	if (platform === "ios" && devKeepsSim(ctx.env))
		for (const c of outcome.claimed)
			if (!isPhysicalDevice(c.device)) ctx.store().markPersistent(platform, c.device.id, ctx.now());
	// a phone is never shut down: nothing to do (or warn about) for it at the end
	const sims = outcome.claimed.filter((c) => !isPhysicalDevice(c.device));
	// dev's own device goes down with the session (Ctrl-C, a killed terminal, Metro exiting) unless --no-shutdown;
	// `shutdownReleasedDevices` leaves a sim that was already running when leased alone
	const release = async () => {
		if (opts.shutdown && sims.length > 0)
			await shutdownDevices(
				ctx,
				owner,
				sims.map((c) => c.lease)
			);
		await session.data.release();
	};
	const deviceId = outcome.claimed[0]?.device.id;
	const port = ports[0]?.port;
	if (deviceId === undefined || port === undefined) {
		await release();
		return err("claim returned no device / port");
	}
	return ok({
		deviceId,
		deviceName: outcome.claimed[0]?.device.name,
		app: tracker.installed(),
		ensure: app,
		physical: outcome.claimed[0] !== undefined && isPhysicalDevice(outcome.claimed[0].device),
		port,
		leaseIds,
		release,
	});
}

/** A device already held: lease only the Metro port, boot the device if needed and install the app. */
async function openHeldSession(
	ctx: CommandContext,
	ui: DevUi,
	deps: DevDeps,
	owner: Owner,
	platform: Platform,
	opts: DevOpts,
	device: SessionDevice,
	early: EarlyMetro,
	tracker: InstallTracker,
	deviceId: string
): AsyncResult<Session> {
	const app = device.ensure;
	const ports = await claimRunPorts(ctx, owner, [opts.port], deps.pid, deps.isPortFree, "warden dev");
	if (!ports.success) return ports;
	const leaseIds = ports.data.map((p) => p.leaseId);
	const release = () => releaseDevices(ctx, leaseIds, { touch: false }).then(() => undefined);
	const port = ports.data[0]?.port;
	if (port === undefined) {
		await release();
		return err("no Metro port leased");
	}
	early.start(port, deviceId);
	const booted = await bootHeldDevice(ctx, ui, owner, platform, deviceId);
	if (!booted.success) {
		await release();
		return booted;
	}
	const showing = showDevice(ctx, ui, platform, deviceId, opts.headless === true);
	const ensured = await tracker.noteInstall(ctx, owner, platform, deviceId, app);
	await showing;
	if (!ensured.success) {
		await release();
		return err(`app on ${deviceId}: ${ensured.error}`);
	}
	ctx.err(`warden dev: app ${ensured.data.source} on ${deviceId} [${ensured.data.hash}]`);
	const deviceName = ctx
		.store()
		.listDevices(platform)
		.find((d) => d.id === deviceId)?.name;
	return ok({
		deviceId,
		deviceName,
		app: tracker.installed(),
		ensure: app,
		physical: device.physical,
		port,
		leaseIds,
		release,
	});
}

/**
 * The Keychain ACL shim for `warden dev`'s raw `simctl launch` (it never goes through the driver): `keychainAcl`, else
 * what the device's inject state says, read again before every launch so a `warden ui open --keychain-acl` in between
 * is kept. On a simulator: the `SIMCTL_CHILD_*` env that loads the dylib with the shim; a phone enforces ACLs itself.
 */
async function keychainAclLaunchEnv(
	ctx: CommandContext,
	udid: string,
	keychainAcl: boolean | undefined
): AsyncResult<Record<string, string>> {
	if (isPhysicalIosId(udid)) {
		if (keychainAcl === true)
			warn(ctx, `warden dev: --keychain-acl ignored on ${udid}: a physical device enforces ACLs itself`);
		return ok({});
	}
	const [{ createInjectChannel, injectStatePath, locateInjectDylibFor, nodeInjectFs }, { rawLaunchKeychainAcl }] =
		await Promise.all([
			import("@delacour/warden-e2e/driver/ios/inject"),
			import("@delacour/warden-e2e/driver/ios/ios-keychain-acl"),
		]);
	const home = wardenHome(ctx.env);
	const channel = createInjectChannel({
		statePath: injectStatePath(home, udid),
		now: ctx.now,
		sleep: (ms) => Bun.sleep(ms),
	});
	const version = currentBuild().version;
	const launch = rawLaunchKeychainAcl({
		channel,
		fs: nodeInjectFs,
		enabled: keychainAcl,
		dylib: () => locateInjectDylibFor({ env: ctx.env, wardenHome: home, version }),
	});
	if (!launch.success) return err(`--keychain-acl: ${launch.error.message}`);
	return ok(launch.data.env);
}

/**
 * Point the dev client on `deviceId` at Metro. iOS: relaunch it with `--initialUrl` (`simctl openurl`
 * raises an "Open in …?" alert), which needs no scheme; Android: `adb reverse` first, so 127.0.0.1
 * reaches the host, then the dev-client deep link (the only use of `scheme`). A physical iPhone
 * (`phoneHost` set) is relaunched through devicectl at the Mac's LAN address; an Android phone over
 * USB takes the `adb reverse` path like an emulator. Returns the Metro URL the client was given.
 */
async function openDevClient(
	ctx: CommandContext,
	platform: Platform,
	deviceId: string,
	project: Project,
	scheme: SchemeOf,
	port: number,
	keychainAcl: boolean | undefined,
	phoneHost: (() => string | undefined) | undefined
): AsyncResult<string> {
	if (platform === "ios" && phoneHost !== undefined) {
		// on a phone this only warns that --keychain-acl is ignored
		const acl = await keychainAclLaunchEnv(ctx, deviceId, keychainAcl);
		if (!acl.success) return acl;
		return openPhoneClient(ctx, deviceId, project, port, phoneHost());
	}
	const opened = await openLocalClient(ctx, platform, deviceId, project, scheme, port, keychainAcl);
	return opened.success ? ok(metroUrl(port)) : opened;
}

/** `openDevClient` on a simulator / emulator / USB Android phone: Metro is reached on 127.0.0.1. */
async function openLocalClient(
	ctx: CommandContext,
	platform: Platform,
	deviceId: string,
	project: Project,
	scheme: SchemeOf,
	port: number,
	keychainAcl: boolean | undefined
): AsyncResult<void> {
	const launchEnv = platform === "ios" ? await keychainAclLaunchEnv(ctx, deviceId, keychainAcl) : ok({});
	if (!launchEnv.success) return launchEnv;
	const env = launchEnv.data;
	const run = async (argv: string[]): AsyncResult<void> => {
		const res = await ctx.exec(argv, Object.keys(env).length > 0 && argv[1] === "simctl" ? { env } : undefined);
		return res.exitCode === 0
			? ok(undefined)
			: err(`${argv.join(" ")}: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
	};
	const bundle = bundleIdFor(project, platform);
	if (!bundle.success) return bundle;
	if (project.framework === "react-native") {
		for (const argv of bareAppLaunchArgvs(platform, deviceId, bundle.data, port)) {
			const step = await run(argv);
			if (!step.success) return step;
		}
		return ok(undefined);
	}
	if (platform === "ios") return run(devClientLaunchArgv(deviceId, bundle.data, metroUrl(port), DEV_CLIENT_ARGS));
	const reverse = await run(adbReverseArgv(deviceId, port));
	if (!reverse.success) return reverse;
	const resolved = await scheme();
	if (!resolved.success) return resolved;
	const url = devClientUrl(resolved.data, port);
	return run(
		adbShellArgv(["adb", "-s", deviceId], ["am", "start", "-a", "android.intent.action.VIEW", "-d", url, bundle.data])
	);
}

/** `openDevClient` on a physical iPhone: relaunch the app through devicectl, pointed at Metro on `host`. */
async function openPhoneClient(
	ctx: CommandContext,
	udid: string,
	project: Project,
	port: number,
	host: string | undefined
): AsyncResult<string> {
	if (host === undefined) return err(NO_LAN_HOST);
	const bundle = bundleIdFor(project, "ios");
	if (!bundle.success) return bundle;
	const url = `http://${host}:${port}`;
	const args =
		project.framework === "react-native"
			? ["-RCT_jsLocation", `${host}:${port}`]
			: devClientLaunchArgs(url, DEV_CLIENT_ARGS);
	const argv = phoneLaunchArgv(udid, bundle.data, args);
	const res = await ctx.exec(argv);
	return res.exitCode === 0 ? ok(url) : err(`${argv.join(" ")}: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
}

/**
 * What a fresh Expo app is missing for a dev-client run, with the fix, before anything is leased or
 * built: the platform's bundle id, and `expo-dev-client` (Metro is started with `--dev-client`).
 */
function preflight(project: Project, platform: Platform): Result<void> {
	const bundle = bundleIdFor(project, platform);
	if (!bundle.success) return bundle;
	if (project.framework === "expo" && missingPackages(project.root, ["expo-dev-client"]).length > 0)
		return err(`expo-dev-client isn't installed in ${project.root} — run: bunx expo install expo-dev-client`);
	return ok(undefined);
}

/** What `warden dev` asks `ensureApp` for: a missing `dev` variant falls back, an explicit `--variant` must exist. */
function ensureOptions(start: string, variant: string, opts: DevOpts): Result<EnsureOptions> {
	const install = parseInstallFlags(opts);
	if (!install.success) return install;
	return ok({
		project: start,
		eas: opts.eas,
		build: opts.build,
		variant,
		...(opts.variant === undefined ? { variantOptional: true } : {}),
		...(opts.bundleId !== undefined ? { bundleId: opts.bundleId } : {}),
		...install.data,
	});
}

type Running = {
	session: Session;
	platform: Platform;
	project: Project;
	scheme: SchemeOf;
	launch: MetroLaunchHandle;
	aborted: { now: boolean };
	owner: Owner;
	/** what `ensureApp` is asked for (`R` reinstalls with the same options) */
	app: EnsureOptions;
	/** the live run state: `run.launch` is the current Metro, replaced by `c` */
	run: DevRun;
	early: EarlyMetro;
};

/** A Metro restart in flight: `runMetro` waits for the replacement's exit, not the old one's. */
type MetroSwap = { pending: Promise<Metro | undefined> | undefined };

/** Metro's exit code; a restart (`M` / `c` / `warden dev restart-metro`) hands over to the replacement, whose exit ends the session instead. */
async function metroExit(first: MetroProc, swap: MetroSwap): Promise<number> {
	let code = await first.exited;
	while (swap.pending) {
		const next = await swap.pending;
		swap.pending = undefined;
		if (next === undefined) break;
		code = await next.proc.exited;
	}
	return code;
}

/** `ctx` with its lines going to `log`: an action key's progress lands in its own row. */
function scopedCtx(ctx: CommandContext, log: (line: string) => void): CommandContext {
	return { ...ctx, out: log, err: log };
}

/** iOS: shut the leased sim down, boot it again, bring its window back. The lease stays. */
async function restartDevice(
	ctx: CommandContext,
	ui: DevUi,
	r: Running,
	headless: boolean,
	log: (line: string) => void
) {
	const { deviceId } = r.session;
	if (r.session.physical) return err(`${deviceId} is a physical device: warden never shuts down or boots it`);
	const provider = providerFor(r.platform, ctx, r.owner);
	log(`shutting down ${deviceId}`);
	const down = await provider.shutdown(deviceId);
	if (!down.success) return down;
	await stopHelperAfter(ctx)(deviceId);
	log("booting");
	const ready = await bootAndWait(provider, deviceId);
	if (!ready.success) return ready;
	await provider.afterReady?.(deviceId);
	await showDevice(ctx, ui, r.platform, deviceId, headless);
	return ok(undefined);
}

/**
 * Stop the current Metro and start another (with `--clear` when `clear`) on the same leased port. `swap` tells `runMetro` to follow
 * the replacement; a replacement that does not come up leaves no Metro, and the session ends as when Metro dies.
 */
async function restartMetro(ctx: CommandContext, r: Running, swap: MetroSwap, clear: boolean): AsyncResult<string> {
	if (swap.pending) return err("Metro is already restarting");
	let settle: (metro: Metro | undefined) => void = () => undefined;
	swap.pending = new Promise<Metro | undefined>((resolve) => {
		settle = resolve;
	});
	const { deviceId, port } = r.session;
	try {
		ctx.err("stopping Metro");
		await r.run.launch?.stop();
		// Expo's `--clear` is `--reset-cache` for the community CLI
		const extra = clear ? [r.project.framework === "react-native" ? "--reset-cache" : "--clear"] : [];
		ctx.err(`starting Metro${extra.map((a) => ` ${a}`).join("")} on :${port}`);
		r.early.start(port, deviceId, extra);
		const started = await r.run.launch?.pending;
		if (started?.success !== true) {
			settle(undefined);
			return err(started?.error ?? "Metro was not restarted");
		}
		settle(started.data);
		return ok(started.data.url);
	} catch (error) {
		settle(undefined);
		return err(error instanceof Error ? error.message : String(error));
	}
}

/** The ` — open <link> yourself` hint after a failed open: the deep link at the address the device reaches Metro on, if any. */
async function openYourself(
	r: Running,
	port: number,
	phoneHost: (() => string | undefined) | undefined
): Promise<string> {
	const host = phoneHost ? phoneHost() : "127.0.0.1";
	if (host === undefined) return "";
	const scheme = await r.scheme();
	return scheme.success ? ` — open ${devClientUrl(scheme.data, port, host)} yourself` : "";
}

/** The LAN-address lookup for a phone's dev client; undefined when the session's device is not a phone. */
function phoneHostOf(ctx: CommandContext, deps: DevDeps, r: Running): (() => string | undefined) | undefined {
	return r.session.physical && r.platform === "ios" ? () => lanHostOf(ctx, deps) : undefined;
}

/** What the dashboard's action keys call back into, for this run. */
function devActions(ui: DevUi, deps: DevDeps, opts: DevOpts, r: Running, swap: MetroSwap): DevActionHost {
	const ctx = ui.ctx;
	const { deviceId, port } = r.session;
	return {
		openClient: (log) =>
			openDevClient(
				scopedCtx(ctx, log),
				r.platform,
				deviceId,
				r.project,
				r.scheme,
				port,
				opts.keychainAcl,
				phoneHostOf(ctx, deps, r)
			).then((opened) => (opened.success ? ok(undefined) : opened)),
		reinstall: async (log) => {
			const ensured = await deps.ensureApp(scopedCtx(ctx, log), r.owner, r.platform, deviceId, {
				...r.app,
				installMode: "reinstall",
				buildOutput: log,
			});
			return ensured.success ? ok({ source: ensured.data.source, hash: ensured.data.hash }) : err(ensured.error);
		},
		restartSim: (log) => restartDevice(scopedCtx(ctx, log), ui, r, opts.headless === true, log),
		restartMetro: (log, clear) => restartMetro(scopedCtx(ctx, log), r, swap, clear),
	};
}

/**
 * Records the run in the dev-session registry (`warden dev logs` and other processes find it there) and returns the
 * function that takes it out again. Best-effort: a registry that can't be written costs those lookups, not the run.
 */
function registerDevSession(ctx: CommandContext, deps: DevDeps, r: Running, metroUrl: string): () => void {
	const leaseId = r.session.leaseIds[0];
	if (leaseId === undefined) return () => undefined;
	writeDevSession(ctx.env, {
		version: 1,
		leaseId,
		pid: deps.pid,
		platform: r.platform,
		deviceId: r.session.deviceId,
		port: r.session.port,
		metroUrl,
		logDir: join(wardenHome(ctx.env), "dev", leaseId),
		projectRoot: r.project.root,
		startedAt: new Date(ctx.now()).toISOString(),
	});
	return () => removeDevSession(ctx.env, leaseId);
}

/**
 * Starts the session's devtools broker (one CDP socket shared by `warden ui`, `warden mcp` and the perf keys) and
 * records its socket in the registry. Without it those verbs fall back to their own connection. Resolves with the
 * function that closes it.
 */
async function startDevBroker(
	ui: DevUi,
	deps: DevDeps,
	r: Running,
	metroUrl: string,
	appId: string | undefined
): AsyncResult<() => Promise<void>> {
	const leaseId = r.session.leaseIds[0];
	if (deps.startBroker === undefined || leaseId === undefined) return err("no devtools broker for this session");
	const task = ui.task("devtools", "devtools");
	let attached = false;
	const started = await deps.startBroker({
		metroUrl,
		device: {
			...(r.platform === "ios" ? { deviceName: r.session.deviceName } : {}),
			...(appId !== undefined ? { appId } : {}),
		},
		logDir: join(wardenHome(ui.ctx.env), "dev", leaseId),
		log: (line) => task.log(line),
		onState: (state) => {
			if (state.phase === "attached" && !attached) {
				attached = true;
				task.ok(state.deviceName);
			} else if (state.phase === "yielded") task.log("yielded to another debugger (warden ui devtools resume)");
		},
	});
	if (!started.success) {
		task.fail(started.error.message);
		return err(started.error.message);
	}
	updateDevSession(ui.ctx.env, leaseId, { brokerSocket: started.data.socketPath });
	return ok(async () => {
		updateDevSession(ui.ctx.env, leaseId, { brokerSocket: undefined });
		await started.data.close();
	});
}

/** The opt-in extras of a running session: the HUD sampler (the ui's) and the devtools broker (ours). */
type DevExtras = {
	features(): DevFeatures;
	set(feature: DevFeature, on: boolean): Promise<DevControlResponse>;
	close(): Promise<void>;
};

/**
 * Off unless `--hud` / `--devtools` or `warden dev enable` asks: a dev session is build, Metro, sim and app, and
 * nothing samples or holds a CDP socket the agent did not ask for. Toggles run one at a time (the control socket
 * queues them).
 */
function devExtras(ui: DevUi, deps: DevDeps, r: Running, metroUrl: string, appId: string | undefined): DevExtras {
	let closeBroker: (() => Promise<void>) | undefined;
	const features = (): DevFeatures => ({ hud: ui.hudOn(), devtools: closeBroker !== undefined });
	const answer = (result: Result<void>): DevControlResponse =>
		result.success ? { ok: true, features: features() } : { ok: false, error: result.error, features: features() };
	const setDevtools = async (on: boolean): AsyncResult<void> => {
		if (on && closeBroker === undefined) {
			const started = await startDevBroker(ui, deps, r, metroUrl, appId);
			if (!started.success) return started;
			closeBroker = started.data;
		} else if (!on && closeBroker !== undefined) {
			const close = closeBroker;
			closeBroker = undefined;
			await close();
			ui.task("devtools", "devtools").ok("off");
		}
		return ok(undefined);
	};
	return {
		features,
		set: async (feature, on) => answer(feature === "hud" ? ui.setHud(on) : await setDevtools(on)),
		close: async () => {
			await setDevtools(false);
		},
	};
}

/** `warden dev restart-metro` on this session: through the ui, so the dashboard shows it as its restart row. */
async function restartMetroOnRequest(
	ui: DevUi,
	host: DevActionHost,
	extras: DevExtras,
	clear: boolean
): Promise<DevControlResponse> {
	const restarted = await ui.restartMetro(clear, host);
	return restarted.success
		? { ok: true, features: extras.features(), metroUrl: restarted.data }
		: { ok: false, error: restarted.error, features: extras.features() };
}

/**
 * Serves `warden dev enable|disable|status|restart-metro` for this session on `<logDir>/control.sock` and records the
 * socket in the registry. Best-effort: without it the extras stay as the flags left them and Metro restarts only from
 * the dashboard. Resolves with the function that closes it.
 */
async function serveDevExtras(
	ui: DevUi,
	r: Running,
	extras: DevExtras,
	host: DevActionHost
): Promise<() => Promise<void>> {
	const ctx = ui.ctx;
	const leaseId = r.session.leaseIds[0];
	if (leaseId === undefined) return async () => undefined;
	const served = await serveDevControl(controlSocketPath(join(wardenHome(ctx.env), "dev", leaseId)), (request) => {
		switch (request.op) {
			case "status":
				return Promise.resolve({ ok: true, features: extras.features() });
			case "set":
				return extras.set(request.feature, request.on);
			case "restart-metro":
				return restartMetroOnRequest(ui, host, extras, request.clear);
		}
	});
	if (!served.success) {
		warn(
			ctx,
			`warden dev: no control socket (${served.error}); warden dev enable|disable|restart-metro won't reach this session`
		);
		return async () => undefined;
	}
	updateDevSession(ctx.env, leaseId, { controlSocket: served.data.socketPath });
	return () => served.data.close();
}

/** The extras and their control socket, with `--devtools` applied; resolves with the function that stops them all. */
async function startDevExtras(
	ui: DevUi,
	deps: DevDeps,
	opts: DevOpts,
	r: Running,
	metroUrl: string,
	appId: string | undefined,
	host: DevActionHost
): Promise<() => Promise<void>> {
	const extras = devExtras(ui, deps, r, metroUrl, appId);
	const closeControl = await serveDevExtras(ui, r, extras, host);
	if (opts.devtools === true) {
		const started = await extras.set("devtools", true);
		if (!started.ok) warn(ui.ctx, `warden dev: devtools didn't start (${started.error})`);
	}
	return async () => {
		await closeControl();
		await extras.close();
	};
}

/** Metro (started early, verified to serve this project) with the dev client opened on it; resolves with Metro's exit code. */
async function runMetro(ui: DevUi, deps: DevDeps, opts: DevOpts, r: Running): Promise<number> {
	const ctx = ui.ctx;
	const { deviceId, deviceName, app, port, leaseIds, release } = r.session;
	const json = opts.json === true;
	const swap: MetroSwap = { pending: undefined };
	const stop = holdLeases(ctx, deps, leaseIds, (signal) => {
		r.aborted.now = true;
		r.run.launch?.started?.proc.kill(signal);
	});
	let unregister = () => {};
	let closeExtras = async (): Promise<void> => undefined;
	try {
		const metro = await r.launch.pending;
		if (!metro.success) {
			reportError(ctx, "dev", metro.error);
			return 1;
		}
		unregister = registerDevSession(ctx, deps, r, metro.data.url);
		if (opts.open) {
			const clientTask = ui.task("client", "dev client");
			const phoneHost = phoneHostOf(ctx, deps, r);
			const opened = await openDevClient(
				ctx,
				r.platform,
				deviceId,
				r.project,
				r.scheme,
				port,
				opts.keychainAcl,
				phoneHost
			);
			if (opened.success) {
				clientTask.ok(opened.data);
				note(ctx, `warden dev: opened the dev client on ${deviceId} at ${opened.data}`);
			} else {
				clientTask.fail(opened.error);
				warn(
					ctx,
					`warden dev: couldn't open the dev client (${opened.error})${await openYourself(r, port, phoneHost)}`
				);
			}
		}
		const bundle = bundleIdFor(r.project, r.platform);
		const actions = devActions(ui, deps, opts, r, swap);
		closeExtras = await startDevExtras(
			ui,
			deps,
			opts,
			r,
			metro.data.url,
			bundle.success ? bundle.data : undefined,
			actions
		);
		// one line, not `emit`'s indented document: warden dev keeps running, so readers take the first stdout line
		if (json) {
			const ready: DevJson = {
				schemaVersion: SCHEMA_VERSIONS["warden.dev"],
				udid: deviceId,
				port,
				metroUrl: metro.data.url,
				leaseIds,
				source: r.project.source,
			};
			ctx.out(JSON.stringify(ready));
		} else
			ui.ready({
				platform: r.platform,
				deviceId,
				deviceName,
				port,
				metroUrl: metro.data.url,
				leaseIds,
				app,
				projectName: r.project.name,
				...(bundle.success ? { bundleId: bundle.data } : {}),
				actions,
			});
		return await metroExit(metro.data.proc, swap);
	} finally {
		await closeExtras();
		unregister();
		stop();
		await ui.close();
		await release();
	}
}

/** Mutable state shared by the early Metro start, the signal handler and the claim. */
type DevRun = { aborted: { now: boolean }; launch: MetroLaunchHandle | undefined; metroFailed: boolean };

/** The env an early Metro gets: a session child's, minus what is not leased yet (the device, while it is still being claimed). */
function earlyMetroEnv(ctx: CommandContext, port: number, deviceId: string | undefined, headless: boolean) {
	const env = childEnv(ctx.env, { claimed: [], reclaimed: [] }, [{ leaseId: "", port }]);
	delete env.WARDEN_LEASE_IDS;
	if (deviceId !== undefined) {
		env.WARDEN_UDIDS = deviceId;
		env.WARDEN_UDID_0 = deviceId;
	}
	setHeadlessEnv(env, headless);
	return env;
}

/**
 * Where Metro prints without a dashboard. The app's logs come with it, so credentials are masked when a program reads
 * them (`--json`, or stdout is not a terminal). A person's terminal goes to Metro itself: piped, Expo takes no keys.
 */
async function plainMetroOutput(deps: DevDeps, opts: DevOpts): Promise<DevSpawnOutput> {
	const json = opts.json === true;
	if (opts.showSecrets === true || (!json && stdoutIsTty(deps))) return json ? "stderr" : "inherit";
	return { kind: "tee", to: json ? "stderr" : "stdout", mask: await loadMetroMask(), onData: () => {} };
}

/**
 * Spawn Metro the way the ui wants it: in a PTY it renders (handing the ui the terminal and its
 * exit), else on `plain`. Metro is gone when `exited` resolves, never because a key was sent.
 */
function spawnMetro(
	ui: DevUi,
	deps: DevDeps,
	cmd: string[],
	env: Record<string, string | undefined>,
	cwd: string,
	plain: DevSpawnOutput
): MetroProc {
	const mode = ui.metro;
	if (mode.kind === "inherit") return deps.spawn(cmd, env, cwd, plain);
	const { cols, rows } = mode.size();
	const proc = deps.spawn(cmd, env, cwd, { kind: "pty", cols, rows, onData: (chunk) => mode.onData(chunk) });
	if (proc.terminal) mode.attach(proc.terminal, proc.exited);
	return proc;
}

/** Metro started the moment its port is leased, while the device is still being claimed. */
function earlyMetro(
	ui: DevUi,
	deps: DevDeps,
	opts: DevOpts,
	project: Project,
	readyTimeoutMs: number,
	run: DevRun,
	plain: DevSpawnOutput
): EarlyMetro {
	const projectRoot = project.root;
	const ctx = ui.ctx;
	return {
		start: (port, deviceId, extraArgs = []) => {
			const base = splitCommand(ctx.argv).cmd;
			const metroTask = ui.task("metro", "Metro");
			const handle = launchMetro(
				{
					probe: deps.probe,
					now: ctx.now,
					sleep: deps.sleep,
					spawn: (cmd, metroEnv, cwd) => spawnMetro(ui, deps, cmd, metroEnv, cwd, plain),
					...(deps.expoBin ? { expoBin: deps.expoBin } : {}),
					...(deps.reactNativeBin ? { reactNativeBin: deps.reactNativeBin } : {}),
					git: (root) => readGitFactsSync(root, { cache: ctx.git }),
				},
				{
					projectRoot,
					port,
					env: earlyMetroEnv(ctx, port, deviceId, opts.headless === true),
					args: [...base, ...extraArgs.filter((arg) => !base.includes(arg))],
					readyTimeoutMs,
					aborted: () => run.aborted.now,
					...(project.framework === "react-native" ? { framework: "react-native" as const } : {}),
				}
			);
			run.launch = handle;
			void handle.pending.then((result) => {
				if (result.success) metroTask.ok(result.data.url);
				else {
					run.metroFailed = true;
					metroTask.fail(result.error);
				}
			});
		},
		aborted: () => run.aborted.now || run.metroFailed,
	};
}

/** Stop Metro after a failed dev-build session; a claim given up because Metro itself failed reports Metro's error. */
async function sessionFailureMessage(error: string, launch: MetroLaunchHandle | undefined): Promise<string> {
	await launch?.stop();
	const metro = error === INTERRUPTED ? await launch?.pending : undefined;
	return metro !== undefined && !metro.success ? metro.error : error;
}

/** Is `target` `dir` or inside it? */
function within(dir: string, target: string): boolean {
	const rel = relative(dir, target);
	return !rel.startsWith("..") && !isAbsolute(rel);
}

/** An app found below where dev was started (a monorepo root): say which one it is. */
function noteAppBelow(ctx: CommandContext, start: string, project: Project): void {
	if (project.root !== start && within(start, project.root))
		note(ctx, `app ${relative(start, project.root)} (${project.name})`);
}

/**
 * Started at a monorepo root with several apps below it and nothing above: a person picks one, anyone
 * else gets `start` back (the project lookup then names the apps and `--project`). One app below is
 * used without asking.
 */
async function pickApp(ctx: CommandContext, start: string, opts: DevOpts): AsyncResult<string> {
	const stopAt = (await readGitFacts(ctx.exec, start, ctx.git))?.toplevel;
	const overlay = await overlayDirUnlessRepoConfig(ctx.exec, start, stopAt, ctx.env, ctx.git);
	const choices = appChoices(start, stopAt, overlay);
	if (choices.length === 0 || !ctx.ui.interactive || opts.json === true) return ok(start);
	const answer = await ctx.ui.select(
		`Which app? (several under ${start}; --project <dir> skips this)`,
		choices.map((dir) => ({ value: dir, label: relative(start, dir) }))
	);
	if (answer === undefined) {
		ctx.ui.cancelled("Aborted.");
		return err("no app picked");
	}
	return ok(answer);
}

/** The project the dev build is for: the `--bundle-id` override applies to this platform, an unset `--variant` is optional. */
function devProjectContext(ctx: CommandContext, platform: Platform, opts: DevOpts, start: string, variant: string) {
	return projectContextFor(ctx, {
		start,
		...(opts.bundleId !== undefined ? { bundleId: { [platform]: opts.bundleId } } : {}),
		variant,
		...(opts.variant === undefined ? { variantOptional: true } : {}),
	});
}

/** Why the dev session cannot go on (Metro never started, the deep-link scheme did not resolve), after releasing what it holds; undefined when ready. */
async function unreadyReason(
	session: Session,
	launch: MetroLaunchHandle | undefined,
	scheme: SchemeOf | undefined
): Promise<string | undefined> {
	if (launch === undefined) {
		await session.release();
		return "Metro was not started";
	}
	const resolved = scheme ? await scheme() : undefined;
	if (resolved && !resolved.success) {
		await launch.stop();
		await session.release();
		return resolved.error;
	}
	return undefined;
}

/** Only Android's dev-client deep link needs the scheme, and only when the client is opened (a bare app has none). */
function needsScheme(opts: DevOpts, platform: Platform, project: Project): boolean {
	return opts.open && platform === "android" && project.framework === "expo";
}

/**
 * `warden dev [platform] [-- <expo start args>]` (platform defaults to ios): the worktree-friendly `expo run:*`. Installs the dev
 * build matching the native fingerprint (installed → shared cache → EAS → local build, `dev` variant
 * when the project has one), so a worktree whose native code matches any earlier build skips Xcode /
 * Gradle entirely; then starts Metro on a leased port and opens the dev client on the device.
 */
async function dev(
	rawCtx: CommandContext,
	deps: DevDeps,
	platformArg: string | undefined,
	opts: DevOpts
): Promise<number> {
	const hudInterval = parseHudInterval(opts.hudInterval);
	if (!hudInterval.success) {
		reportError(rawCtx, "dev", `--hud-interval: ${hudInterval.error}`);
		return 1;
	}
	if (opts.host !== undefined) {
		const { hostDevConflicts } = await import("./dev-host");
		const conflicts = hostDevConflicts(opts);
		if (conflicts.length > 0) {
			reportError(rawCtx, "dev", `--host can't be used with ${conflicts.join(", ")}`);
			return 1;
		}
	}
	// everything that can be wrong with the request or the app is found (and offered a fix) on the plain
	// terminal, before the dashboard takes the screen: a failure there is a line, not a flash
	const prepared = await prepareDev(rawCtx, platformArg, opts);
	if (!prepared.success) {
		reportError(rawCtx, "dev", prepared.error);
		return 1;
	}
	if (opts.host !== undefined) return devHost(rawCtx, deps, prepared.data, opts, opts.host);
	// several usable phones are asked about (or refused: ambiguous_device, exit 2) before anything is leased or drawn
	const picked = await pickDevPhone(rawCtx, prepared.data);
	if (picked.kind === "exit") return picked.code;
	const devOpts = picked.opts;
	const uiOpts: DevUiOpts = {
		json: opts.json,
		tui: opts.tui,
		hud: { enabled: opts.hud === true, intervalMs: hudInterval.data },
	};
	const ui = deps.selectUi?.(rawCtx, uiOpts) ?? (await selectDevUi(rawCtx, uiOpts, deps.loadTui));
	try {
		return await devWithUi(ui, deps, prepared.data, devOpts);
	} finally {
		await ui.close();
	}
}

/** `--host`: hand the prepared request to `dev-host.ts` (plain output, no dashboard). */
async function devHost(ctx: CommandContext, deps: DevDeps, p: Prepared, opts: DevOpts, host: string): Promise<number> {
	const { devOnHost } = await import("./dev-host");
	return devOnHost(ctx, deps, {
		host,
		platform: p.platform,
		owner: p.owner,
		timeoutMs: p.timeoutMs,
		project: p.project,
		app: p.app,
		scheme: lazyScheme(ctx, p.project, opts.scheme),
		flags: opts,
	});
}

/**
 * `--physical` with no phone held: `pickPhysical` as `warden run` does. The chosen phone is named in the options
 * (`--udid` / `--serial` on the claim), so the claim re-checks it.
 */
async function pickDevPhone(
	ctx: CommandContext,
	prepared: Prepared
): Promise<{ kind: "ok"; opts: DevOpts } | { kind: "exit"; code: number }> {
	const { opts, platform, owner } = prepared;
	if (!isPhysicalClaim(opts)) return { kind: "ok", opts };
	const held = heldDevice(ctx, owner, platform, opts);
	if (!held.success || held.data !== undefined) return { kind: "ok", opts };
	const flags = devClaimFlags(platform, opts);
	if (!flags.success) return { kind: "ok", opts };
	const { canPrompt, pickPhysical, reportPick } = await import("../physical-pick");
	const picked = await pickPhysical(ctx, owner, [flags.data], { prompt: canPrompt(ctx, { json: opts.json }) });
	if (picked.kind !== "ok") return { kind: "exit", code: reportPick(ctx, "dev", picked) };
	const ids = picked.flags[0]?.request.physical?.ids;
	if (ids === undefined || opts.physicalUdid !== undefined || opts.physicalSerial !== undefined)
		return { kind: "ok", opts };
	return { kind: "ok", opts: platform === "ios" ? { ...opts, physicalUdid: ids } : { ...opts, physicalSerial: ids } };
}

/**
 * The platform and the options as the session reads them (`physicalOpts`), with a `--physical` claim's own checks
 * (--headless, a simulator id, --count …, an iPhone `--variant`) done before the dashboard.
 */
function devRequest(platformArg: string | undefined, given: DevOpts): Result<{ platform: Platform; opts: DevOpts }> {
	const platform = parsePlatform(platformArg ?? "ios");
	if (!platform.success) return platform;
	const opts = physicalOpts(platform.data, given);
	if (!isPhysicalClaim(opts)) return ok({ platform: platform.data, opts });
	const flags = devClaimFlags(platform.data, opts);
	if (!flags.success) return flags;
	if (platform.data === "ios" && opts.variant !== undefined)
		return err("--variant builds are simulator builds: a physical iPhone runs the project's dev device build");
	return ok({ platform: platform.data, opts });
}

/** The request and the app, resolved and checked before anything is leased, built or drawn. */
type Prepared = {
	/** the options with `--physical --udid` turned into the named phone's claim (`physicalOpts`) */
	opts: DevOpts;
	platform: Platform;
	timeoutMs: number;
	owner: Owner;
	/** `--project` dir or cwd */
	start: string;
	variant: string;
	project: ProjectContext;
	app: EnsureOptions;
};

/** The repo's `~/.warden` overlay (shared by its worktrees) and the checkout root an overlay config's `root` is relative to. */
async function devOverlay(ctx: CommandContext, start: string): Promise<DevOverlay> {
	const checkoutRoot = (await readGitFacts(ctx.exec, start, ctx.git))?.toplevel;
	const overlayDir = await overlayDirFor(ctx.exec, start, ctx.env, ctx.git);
	return { ...(overlayDir ? { overlayDir } : {}), ...(checkoutRoot ? { checkoutRoot } : {}) };
}

/**
 * Validate the flags, find the project (a dynamic `app.config.*` through `expo config`), then what the app is
 * missing for a dev-client run: with a person at the terminal each fix is offered (`dev-setup.ts`) and the
 * project is read again once one was applied; otherwise the missing pieces are the error, with their commands.
 */
async function prepareDev(ctx: CommandContext, platformArg: string | undefined, given: DevOpts): AsyncResult<Prepared> {
	const request = devRequest(platformArg, given);
	if (!request.success) return request;
	const { opts } = request.data;
	const platform = { data: request.data.platform };
	const timeout = parseDuration(opts.readyTimeout);
	if (!timeout.success) return err(`--ready-timeout: ${timeout.error}`);
	const owner = resolveOwner(ctx);
	const start = projectStart(ctx, opts.project);
	if (!start.success) return start;
	const picked = opts.project === undefined ? await pickApp(ctx, start.data, opts) : ok(start.data);
	if (!picked.success) return picked;
	const variant = opts.variant ?? "dev";
	let project = await devProjectContext(ctx, platform.data, opts, picked.data, variant);
	if (!project.success) return project;
	noteAppBelow(ctx, start.data, project.data.project);
	const interactive = ctx.ui.interactive && opts.json !== true;
	const setup = await offerDevSetup(ctx, diagnoseDev(project.data, await devOverlay(ctx, picked.data)), {
		interactive,
	});
	if (!setup.success) return setup;
	if (setup.data === "changed") {
		project = await devProjectContext(ctx, platform.data, opts, picked.data, variant);
		if (!project.success) return project;
	}
	const ready = preflight(project.data.project, platform.data);
	if (!ready.success) return ready;
	const app = ensureOptions(start.data, variant, opts);
	if (!app.success) return app;
	return ok({
		opts,
		platform: platform.data,
		timeoutMs: timeout.data,
		owner,
		start: start.data,
		variant,
		project: project.data,
		app: app.data,
	});
}

/**
 * The ui for this run: the dashboard when the terminal is interactive and rich, and not `--json` / `--no-tui` /
 * `WARDEN_TUI=0`; else plain (spinner + notes, Metro on the terminal). The dashboard module (and xterm) load
 * only on that path.
 */
export async function selectDevUi(
	ctx: CommandContext,
	opts: DevUiOpts,
	load: LoadTui = () => import("../dev-tui/tui")
): Promise<DevUi> {
	const tui =
		ctx.ui.interactive && ctx.ui.rich && opts.json !== true && opts.tui !== false && ctx.env.WARDEN_TUI !== "0";
	if (!tui) return plainDevUi(ctx);
	const { createDevTui } = await load();
	return createDevTui({ ctx, hud: opts.hud });
}

/** The `claim` step: lease the device + port and install the build, reported on the claim row (plain: under a spinner). */
async function claimDevice(
	ui: DevUi,
	deps: DevDeps,
	a: { owner: Owner; platform: Platform; opts: DevOpts; app: EnsureOptions; early: EarlyMetro }
): AsyncResult<Session> {
	const claimTask = ui.task("claim", `preparing the ${a.platform} dev build`);
	const claim = async (sctx: CommandContext, spinner?: Spinner) => {
		const result = await openSession(sctx, ui, deps, a.owner, a.platform, a.opts, a.app, a.early);
		if (result.success) {
			spinner?.succeed(`${a.platform} dev build on ${result.data.deviceId}`);
			claimTask.ok(result.data.deviceId);
		} else {
			spinner?.fail(`${a.platform} dev build not ready`);
			claimTask.fail(result.error);
		}
		return result;
	};
	// the dashboard's claim row is the progress: an ora spinner would be a second line for the same step, and the
	// claim's stderr lines (`queued #1 of 1 — memory pressure warn`) go under that row, or nobody sees why it waits
	if (ui.metro.kind === "pty") return claim(scopedCtx(ui.ctx, (line) => claimTask.log(line)));
	return withSpinner(ui.ctx, `preparing the ${a.platform} dev build…`, claim);
}

/** `dev`'s session logic, talking to a `DevUi`; everything the person sees goes through `ui`. */
async function devWithUi(ui: DevUi, deps: DevDeps, prepared: Prepared, opts: DevOpts): Promise<number> {
	const ctx = ui.ctx;
	const fail = (message: string) => {
		reportError(ctx, "dev", message);
		return 1;
	};
	const { owner, project, app } = prepared;
	const platform = { data: prepared.platform };
	const plain = ui.metro.kind === "inherit" ? await plainMetroOutput(deps, opts) : "inherit";
	// only Android's deep link needs it, so it is read next to the claim + install, and never for iOS or --no-open
	const scheme = lazyScheme(ctx, project, opts.scheme);
	const schemeNeeded = needsScheme(opts, platform.data, project.project);
	if (schemeNeeded) void scheme();

	const run: DevRun = { aborted: { now: false }, launch: undefined, metroFailed: false };
	const early = earlyMetro(ui, deps, opts, project.project, prepared.timeoutMs, run, plain);
	// the ui asking to quit ends the session as SIGINT does
	ui.onQuit(() => {
		run.aborted.now = true;
		if (run.launch?.started) run.launch.started.proc.kill("SIGINT");
		else void run.launch?.stop();
	});
	const offSignals = FORWARDED_SIGNALS.map((signal) =>
		deps.onSignal(signal, () => {
			run.aborted.now = true;
			void run.launch?.stop();
		})
	);
	if (!opts.json) heading(ctx, "dev", `${platform.data} · ${project.project.name}`);
	const session = await claimDevice(ui, deps, { owner, platform: platform.data, opts, app, early });
	// after the claim: its own lease keeps the background gc off the device it just took (16-1)
	maybeAutoGc(ctx);
	for (const off of offSignals) off();
	if (!session.success) {
		const message = await sessionFailureMessage(session.error, run.launch);
		if (!isPhysicalClaim(opts)) return fail(message);
		// a locked / offline phone keeps its code (device_locked, exit 2 …) as with `warden run`
		const { reportClaimFailure } = await import("../physical-lock");
		return reportClaimFailure(ctx, "dev", message);
	}
	const { launch } = run;
	const unready = await unreadyReason(session.data, launch, schemeNeeded ? scheme : undefined);
	if (unready !== undefined) return fail(unready);
	if (launch === undefined) return fail("Metro was not started");
	return runMetro(ui, deps, opts, {
		session: session.data,
		platform: platform.data,
		// a phone's dev build is installed under the device bundle id (`projects[].ios.device.bundleIdentifier`)
		project: session.data.physical && platform.data === "ios" ? withDeviceBundleId(project.project) : project.project,
		scheme,
		launch,
		aborted: run.aborted,
		owner,
		app: session.data.ensure,
		run,
		early,
	});
}

/** `warden dev` with injectable effects. */
export function createDevCommand(deps: DevDeps): Command {
	return defineCommand({
		name: "dev",
		group: "Run",
		summary:
			"install the cached dev build for this fingerprint, start Metro, open the dev client (replaces expo run:*)",
		register: (cmd, ctx, done) => {
			const claimed = withClaimOptions(
				cmd
					.argument("[platform]", "ios | android (default: ios)")
					.argument("[expoArgs...]", "extra `expo start` args, after --")
			);
			// dev runs on one device: --count stays accepted (1) but is not advertised
			for (const option of claimed.options) if (option.long === "--count") option.hideHelp();
			claimed
				.option("--udid <udid>", "use this device instead of claiming one (with --physical: claim this phone)")
				.option(
					"--physical",
					"claim a connected physical phone/tablet instead of a simulator/emulator (never booted, shown or shut down)"
				)
				.option("--lease <id>", "use the device of this lease")
				.option("--port <from:span>", "Metro port range to lease from", DEV_PORT_SPEC)
				.option("--project <dir>", "project directory (default: cwd)")
				.option("--bundle-id <id>", "override the bundle id / package")
				.option("--variant <name>", "projects[].variants build (default: dev when the project has one)")
				.option("--scheme <scheme>", "dev-client URL scheme (default: exp+<slug>)")
				.option("--ready-timeout <duration>", "wait this long for Metro", DEV_READY_TIMEOUT)
				.option("--no-eas", "don't download EAS builds")
				.option("--no-build", "don't build locally on a cache miss")
				.addOption(installModeOption())
				.option("--reset-keychain", "--install-mode: also reset the iOS simulator's keychain")
				.addOption(legacyCleanOption())
				.option("--hud", "start the perf HUD sampler with the dashboard (default off: h or `warden dev enable hud`)")
				.addOption(new Option("--no-hud", "the HUD is off by default; kept for old scripts").hideHelp())
				.option("--hud-interval <duration>", "HUD sampling interval, at least 200ms", "1s")
				.option(
					"--devtools",
					"start the CDP devtools broker with the session (default off: `warden dev enable devtools`)"
				)
				.option(
					"--keychain-acl",
					"iOS simulator: Keychain items with access control prompt for Face ID / passcode on read, like a phone (kept for the device)"
				)
				.option("--no-keychain-acl", "turn the Keychain ACL shim off for the device")
				.option("--no-open", "don't open the dev client (Metro + the leases only)")
				.option(
					"--host <name>",
					"run on a device of this warden host (a name, auto or cloud): Metro stays here and the app there loads from it"
				)
				.option(
					"--no-tui",
					"plain output: Metro on this terminal, no dashboard (also WARDEN_TUI=0; --json and pipes are always plain)"
				)
				.option(
					"--show-secrets",
					"with --json or when stdout is not a terminal: print passwords, tokens and keys in Metro's output as they are (default: [redacted])"
				)
				.option(
					"--no-shutdown",
					"leave the simulator booted when dev ends (default: shut down the one dev leased, unless it was already running)"
				)
				.addHelpText("after", "\nExamples:\n  warden dev\n  warden dev ios --physical\n  warden dev android -- --clear")
				.action(async (platform, _expoArgs, opts) => done(await dev(ctx, deps, platform, opts)));
			registerDevLogs(cmd, ctx, done);
			registerDevControl(cmd, ctx, done);
		},
	});
}

/** Metro's env in a PTY: no `CI` (Expo drops its menu and QR under it), a terminal type xterm understands. */
export function ptyEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
	const { CI: _ci, ...rest } = env;
	return { ...rest, TERM: "xterm-256color" };
}

export const defaultDevDeps: DevDeps = {
	pid: process.pid,
	startBroker: async (options) => {
		const [{ startBroker }, { withExtensions }] = await Promise.all([
			import("../dev-broker/broker"),
			import("../dev-broker/extensions"),
		]);
		const started = await startBroker(options);
		return started.success ? ok(withExtensions(started.data, options)) : started;
	},
	isPortFree: (port) => isPortFree(port),
	spawn(cmd, env, cwd, stdout) {
		if (typeof stdout === "object" && stdout.kind === "tee") {
			const out = stdout.to === "stderr" ? process.stderr : process.stdout;
			return spawnTee(cmd, env, cwd, stdout.onData, safeWriter(out), safeWriter(process.stderr), stdout.mask);
		}
		if (typeof stdout === "object") {
			const { cols, rows, onData } = stdout;
			const proc = Bun.spawn(cmd, {
				cwd,
				env: ptyEnv(env),
				terminal: {
					cols,
					rows,
					data(_terminal, chunk) {
						onData(chunk);
					},
				},
			});
			const { terminal } = proc;
			return {
				exited: proc.exited.then((code) => exitCodeOf(proc, code)),
				kill: (signal) => proc.kill(signal),
				...(terminal
					? { terminal: { write: (data) => terminal.write(data), resize: (c, r) => terminal.resize(c, r) } }
					: {}),
			};
		}
		const proc = Bun.spawn(cmd, {
			cwd,
			env,
			stdin: "inherit",
			stdout: stdout === "stderr" ? 2 : "inherit",
			stderr: "inherit",
		});
		return { exited: proc.exited.then((code) => exitCodeOf(proc, code)), kill: (signal) => proc.kill(signal) };
	},
	onSignal: processOnSignal,
	every: intervalEvery,
	health: defaultLeaseHealthDeps,
	probe: (port, projectRoot) => metroOwner(bunExec, port, projectRoot),
	sleep: (ms) => Bun.sleep(ms),
	ensureApp: (ctx, owner, platform, deviceId, opts) =>
		ensureAppFor(ctx, defaultAppDeps, owner, platform, deviceId, opts),
	expoBin: (projectRoot) => resolveExpoBin(projectRoot, (cmd) => Bun.which(cmd)),
	reactNativeBin: (projectRoot) => resolveNodeBin(projectRoot, "react-native", (cmd) => Bun.which(cmd)),
};

export const devCommand: Command = createDevCommand(defaultDevDeps);
