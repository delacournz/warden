import { availableParallelism } from "node:os";
import type { Command as Commander, OptionValues } from "@commander-js/extra-typings";
import { defaultMax, profileSlug } from "@delacour/warden-core/allocate";
import { biometricProfile, splitBiometricProfile } from "@delacour/warden-core/biometrics";
import { cameraProfile, splitCameraProfile } from "@delacour/warden-core/camera-profile";
import { maxConcurrent } from "@delacour/warden-core/capacity";
import { type CapacityDeps, type ClaimedDevice, type ClaimOutcome, claimDevices } from "@delacour/warden-core/claim";
import { DEFAULT_PROFILE, DEFAULT_TTL_MS } from "@delacour/warden-core/config.defaults";
import { parseDuration } from "@delacour/warden-core/duration";
import { isGoldenName } from "@delacour/warden-core/golden/golden";
import { processAlive } from "@delacour/warden-core/liveness";
import { detectOwner, inPlaceShellOwner, type OwnerContext, readGitInfo } from "@delacour/warden-core/owner";
import { limitFor, parseOwnerLimit } from "@delacour/warden-core/owner-limit";
import { processStartedAt } from "@delacour/warden-core/process-start";
import { listAvds } from "@delacour/warden-core/providers/android";
import { PRIORITY, parsePriority } from "@delacour/warden-core/queue";
import type { ReclaimMode } from "@delacour/warden-core/reclaim";
import { slimSimulator } from "@delacour/warden-core/sims/slim";
import type { SlimProfile } from "@delacour/warden-core/sims/slim.profile";
import { resolveSlim, type SlimSetting } from "@delacour/warden-core/slim-policy";
import { type DeviceRequest, isPhysicalIosId, type Owner, type Platform } from "@delacour/warden-core/types";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";
import { stopHelperAfter } from "./agent-ui/stop-helper-after";
import { buildCapacityDeps } from "./capacity-deps";
import type { CommandContext } from "./context";
import { warn } from "./output";
import { applyPhysicalAllow, parsePhysicalIds, resolvePhysicalAllow } from "./physical-allow";
import { awaitPhonesUnlocked } from "./physical-lock";
import { providerFor } from "./providers";
import {
	autoArrangeSimWindows,
	type DetachLock,
	type HideDeps,
	type HideStart,
	hideSimWindows,
	openDeviceHubWindows,
	startHideSimWindows,
} from "./sim-windows";

/** Claim options shared by `claim` and `run` (typed by commander's extra-typings). */
export function withClaimOptions<Args extends unknown[], Opts extends OptionValues, Globals extends OptionValues>(
	cmd: Commander<Args, Opts, Globals>
) {
	return cmd
		.option("--profile <slug>", "device profile, e.g. iphone-17 / pixel-10 (android default: first AVD)")
		.option("--runtime <runtime>", "runtime: latest, iOS-26-5, 26.5 …")
		.option("--count <n>", "how many devices", "1")
		.option("--max <n>", "max warden devices of this profile (default: what the machine's capacity allows)")
		.option("--wait <duration>", `queue up to this long for a free device or host capacity (default ${DEFAULT_WAIT})`)
		.option("--no-wait", "fail at once instead of queueing when no device is free")
		.option(
			"--priority <priority>",
			"boot-queue priority: interactive|high|normal|low or a number (env WARDEN_PRIORITY; default by command)"
		)
		.option("--ttl <duration>", "lease TTL without heartbeat (default 30m; bare `claim` by an agent: 5m)")
		.option("--label <label>", "label shown in `warden ls`")
		.option("--adopt", "allow allocating foreign (non-warden) devices")
		.option("--headless", "iOS: close the claimed sims' Simulator.app windows (no window, even with Simulator open)")
		.option("--no-headless", "show the windows even when config / WARDEN_HEADLESS say headless")
		.option("--slim", "iOS: slim the simulator daemons (default; ignored on android)")
		.option(
			"--no-slim",
			"iOS: leave the simulator daemons running (config slim / WARDEN_SLIM=0 also turn slimming off)"
		)
		.option(
			"--biometrics",
			"claim devices with a fingerprint / Face ID enrolled (own pool and golden; config biometrics)"
		)
		.option(
			"--camera",
			"Android: launch the emulator with a file-fed camera (`+cam` device); iOS: no effect, the simulated camera needs no special device"
		)
		.option("--json", "machine-readable output");
}

/**
 * `--physical` / `--serial` / `--udid`: opt in to real phones and tablets. Kept apart from
 * `withClaimOptions` so only commands that handle a physical device (never boot, shut down or
 * arrange it) offer them.
 */
export function withPhysicalOptions<Args extends unknown[], Opts extends OptionValues, Globals extends OptionValues>(
	cmd: Commander<Args, Opts, Globals>
) {
	return cmd
		.option("--physical", "claim a connected physical phone/tablet (never booted, shut down or created by warden)")
		.option("--serial <serial...>", "android: claim these physical devices by adb serial (implies --physical)")
		.option("--udid <udid...>", "ios: claim these physical devices by CoreDevice UDID (implies --physical)");
}

/** Platform from the argument, else (interactive terminal) a picker; undefined = cancelled. */
export async function resolvePlatform(ctx: CommandContext, arg: string | undefined): Promise<Result<Platform>> {
	if (arg !== undefined || !ctx.ui.interactive) return parsePlatform(arg);
	const picked = await ctx.ui.select<Platform>("Which platform?", [
		{ value: "ios", label: "iOS", hint: "simulators" },
		{ value: "android", label: "Android", hint: "emulators" },
	]);
	return picked ? ok(picked) : err("cancelled");
}

export type ClaimFlagValues = {
	profile?: string;
	runtime?: string;
	count?: string;
	max?: string;
	/** a duration, or `false` for `--no-wait` */
	wait?: string | false;
	priority?: string;
	ttl?: string;
	label?: string;
	adopt?: boolean;
	/** `--physical`: only real devices, never create or boot */
	physical?: boolean;
	/** `--serial` (android) / `--udid` (ios): the physical devices to claim; each implies `--physical`. Not named `serial` / `udid`: `dev` and `ui` spread their own options into these values */
	physicalSerial?: string[];
	physicalUdid?: string[];
	/** the run's resolved headless (callers apply `resolveHeadless` first) */
	headless?: boolean;
	/** `--slim` / `--no-slim` (undefined = not passed) */
	slim?: boolean | undefined;
	/** `e2e.<suite>.slim` / preset `slim`, already picked by the caller */
	slimConfig?: SlimSetting | undefined;
	/** top-level config `slim` */
	slimTopLevel?: SlimSetting | undefined;
	/** `--biometrics`, or the suite / preset / top-level config `biometrics` already picked by the caller */
	biometrics?: boolean | undefined;
	/** `--camera`: Android only (the `+cam` identity); iOS leaves the profile unchanged */
	camera?: boolean | undefined;
	/** `e2e.<suite>.golden`, already picked by the caller: `false` creates fresh iOS sims instead of golden clones */
	golden?: boolean | undefined;
	/** `e2e.<suite>.reclaim` / preset `reclaim` / top-level `reclaim`, already picked by the caller (`WARDEN_RECLAIM` applies below it, at release) */
	reclaimConfig?: ReclaimMode | undefined;
};

/** Does the claim ask for physical devices (`--physical`, or naming one with `--serial` / `--udid`)? */
export function isPhysicalClaim(
	values: Pick<ClaimFlagValues, "physical" | "physicalSerial" | "physicalUdid">
): boolean {
	return values.physical === true || values.physicalSerial !== undefined || values.physicalUdid !== undefined;
}

/** Commander values of `withPhysicalOptions`: `--serial` / `--udid` are named `physicalSerial` / `physicalUdid` in {@link ClaimFlagValues}. */
export type PhysicalOptionValues = { physical?: boolean; serial?: string[]; udid?: string[] };

/** `opts` with `--serial` / `--udid` (and `--physical`) moved to the claim values' names; `serial` / `udid` are dropped. */
export function withNamedPhysical<T extends PhysicalOptionValues>(
	opts: T
): Omit<T, "serial" | "udid"> & Pick<ClaimFlagValues, "physicalSerial" | "physicalUdid"> {
	const { serial, udid, ...rest } = opts;
	return {
		...rest,
		...(serial ? { physicalSerial: serial } : {}),
		...(udid ? { physicalUdid: udid } : {}),
	};
}

/** The layers `resolveSlim` merges for a claim. */
export type SlimLayers = { flag?: boolean; config?: SlimSetting; topLevel?: SlimSetting };

export type ClaimFlags = {
	request: DeviceRequest;
	/** how long the claim may wait for a free device / host capacity; 0 = fail at once */
	waitMs: number;
	/** `--priority`, when given (beats `WARDEN_PRIORITY` and the command's default) */
	priority?: number;
	/** the calling command's priority when neither `--priority` nor `WARDEN_PRIORITY` says */
	defaultPriority?: number;
	/** `--max` was not given: with capacity on, the pool grows to what the machine allows */
	maxDefaulted?: true;
	ttlMs: number;
	label?: string;
	/** iOS: close the claimed sims' Simulator.app windows instead of tiling them */
	headless?: true;
	/** iOS daemon slimming layers (flag > suite / preset > top-level config > `WARDEN_SLIM` > on); android ignores them */
	slim?: SlimLayers;
	/** reclaim mode from config; released with `releaseDevices({ reclaim })` (absent: `WARDEN_RECLAIM`, then none) */
	reclaim?: ReclaimMode;
	/** iOS: new sims are fresh `simctl create`s, never golden clones (absent: golden unless `WARDEN_GOLDEN=0`) */
	golden?: false;
};

/** Claim queue wait when `--wait` is not given. */
export const DEFAULT_WAIT = "30m";

/** `interactive|high|normal|low` or a non-negative integer. */
export function parsePriorityFlag(raw: string): Result<number> {
	const parsed = parsePriority(raw);
	return parsed.success ? parsed : err(`--priority: ${parsed.error}`);
}

/** Priority of a claim: `--priority`, else `WARDEN_PRIORITY`, else the command's default, else normal. */
export function resolvePriority(flags: ClaimFlags, env: Record<string, string | undefined>): Result<number> {
	if (flags.priority !== undefined) return ok(flags.priority);
	const fromEnv = env.WARDEN_PRIORITY?.trim();
	if (fromEnv) {
		const parsed = parsePriorityFlag(fromEnv);
		return parsed.success ? parsed : err(`WARDEN_PRIORITY=${fromEnv}: ${parsed.error}`);
	}
	return ok(flags.defaultPriority ?? PRIORITY.normal);
}

export function parsePlatform(value: string | undefined): Result<Platform> {
	if (value === "ios" || value === "android") return ok(value);
	return err(value === undefined ? "missing platform (ios|android)" : `unknown platform "${value}" (ios|android)`);
}

function positiveInt(name: string, raw: string | undefined, fallback: number, min = 1): Result<number> {
	if (raw === undefined) return ok(fallback);
	if (!/^\d+$/.test(raw) || Number(raw) < min) return err(`--${name} must be an integer >= ${min}, got "${raw}"`);
	return ok(Number(raw));
}

/**
 * Validate claim flags; defaults from `config.defaults` and `defaultMax(cores)`. `defaultTtlMs` is
 * what `--ttl` falls back to: wrappers keep the 30 min default (they heartbeat); only bare `claim`
 * by an agent passes the short one. `defaultPriority` is the calling command's queue priority.
 */
export function parseClaimFlags(
	platformArg: string | undefined,
	values: ClaimFlagValues,
	cores: number = availableParallelism(),
	defaultTtlMs: number = DEFAULT_TTL_MS,
	defaultPriority?: number
): Result<ClaimFlags> {
	const platform = parsePlatform(platformArg);
	if (!platform.success) return platform;
	if (isPhysicalClaim(values)) return parsePhysicalClaim(platform.data, values, defaultTtlMs, defaultPriority);
	const count = positiveInt("count", values.count, 1);
	if (!count.success) return count;
	const max = positiveInt("max", values.max, Math.max(defaultMax(cores), count.data), 0);
	if (!max.success) return max;
	const waitMs = values.wait === false ? ok(0) : parseDuration(values.wait ?? DEFAULT_WAIT);
	if (!waitMs.success) return waitMs;
	const priority = values.priority === undefined ? undefined : parsePriorityFlag(values.priority);
	if (priority && !priority.success) return priority;
	const ttlMs = values.ttl === undefined ? ok(defaultTtlMs) : parseDuration(values.ttl);
	if (!ttlMs.success) return ttlMs;

	const request = deviceRequest(values, platform.data, count.data, max.data);
	const flags: ClaimFlags = { request, waitMs: waitMs.data, ttlMs: ttlMs.data };
	if (priority) flags.priority = priority.data;
	if (defaultPriority !== undefined) flags.defaultPriority = defaultPriority;
	return ok(withOptionalFlags(flags, values));
}

/** Flags that make no sense on a device warden never creates, boots or arranges. */
function physicalConflict(values: ClaimFlagValues): string | undefined {
	const arranged = "a physical device is never created, booted or arranged";
	const conflicts: Array<[string, boolean, string]> = [
		["--count", values.count !== undefined && values.count !== "1", arranged],
		["--max", values.max !== undefined, arranged],
		["--slim", values.slim === true, arranged],
		["--headless", values.headless === true, arranged],
		["--runtime", values.runtime !== undefined, arranged],
		["--adopt", values.adopt === true, arranged],
		[
			"--biometrics",
			values.biometrics === true,
			"a real Face ID / fingerprint sensor is never enrolled or matched; run biometric specs on a simulator or emulator",
		],
		["--camera", values.camera === true, "a physical device's camera is never fed from a file"],
	];
	const found = conflicts.find(([, given]) => given);
	return found ? `${found[0]} cannot be used with --physical (${found[2]})` : undefined;
}

/** `--wait`, `--priority` and `--ttl`, validated: the part of a claim every kind shares. */
function parseTiming(
	values: ClaimFlagValues,
	defaultTtlMs: number
): Result<{ flags: Pick<ClaimFlags, "waitMs" | "ttlMs" | "priority"> }> {
	const waitMs = values.wait === false ? ok(0) : parseDuration(values.wait ?? DEFAULT_WAIT);
	if (!waitMs.success) return waitMs;
	const priority = values.priority === undefined ? undefined : parsePriorityFlag(values.priority);
	if (priority && !priority.success) return priority;
	const ttlMs = values.ttl === undefined ? ok(defaultTtlMs) : parseDuration(values.ttl);
	if (!ttlMs.success) return ttlMs;
	return ok({ flags: { waitMs: waitMs.data, ttlMs: ttlMs.data, ...(priority ? { priority: priority.data } : {}) } });
}

/** The physical ids named by `--serial` (android) / `--udid` (ios), checked against the platform. */
function physicalIds(platform: Platform, values: ClaimFlagValues): Result<string[] | undefined> {
	if (platform === "ios" && values.physicalSerial !== undefined)
		return err("--serial is android-only; use --udid for iOS");
	if (platform === "android" && values.physicalUdid !== undefined)
		return err("--udid is ios-only; use --serial for Android");
	const ids = platform === "android" ? values.physicalSerial : values.physicalUdid;
	if (ids === undefined) return ok(undefined);
	const bad = platform === "ios" ? ids.find((id) => !isPhysicalIosId(id)) : undefined;
	if (bad !== undefined) {
		return err(`--udid ${bad} is not a physical iOS device id (simulators are claimed without --physical)`);
	}
	return ok([...new Set(ids)]);
}

/** `parseClaimFlags` for a physical claim: one device per named id (else one), never created or booted. */
function parsePhysicalClaim(
	platform: Platform,
	values: ClaimFlagValues,
	defaultTtlMs: number,
	defaultPriority: number | undefined
): Result<ClaimFlags> {
	const conflict = physicalConflict(values);
	if (conflict) return err(conflict);
	const ids = physicalIds(platform, values);
	if (!ids.success) return ids;
	const timing = parseTiming(values, defaultTtlMs);
	if (!timing.success) return timing;
	const count = ids.data?.length ?? 1;
	const request: DeviceRequest = {
		platform,
		profile: values.profile ?? DEFAULT_PROFILE[platform],
		count,
		max: count,
		physical: ids.data ? { ids: ids.data } : {},
	};
	const flags: ClaimFlags = { request, ...timing.data.flags };
	if (defaultPriority !== undefined) flags.defaultPriority = defaultPriority;
	if (values.label !== undefined) flags.label = values.label;
	return ok(flags);
}

function deviceRequest(values: ClaimFlagValues, platform: Platform, count: number, max: number): DeviceRequest {
	const withBio = biometricProfile(values.profile ?? DEFAULT_PROFILE[platform], values.biometrics === true);
	const profile = cameraProfile(withBio, platform === "android" && values.camera === true);
	const request: DeviceRequest = { platform, profile, count, max };
	if (values.runtime !== undefined) request.runtime = values.runtime;
	if (values.adopt) request.adopt = true;
	return request;
}

/** The flags that only exist when given: `--label`, `--headless`, and `maxDefaulted` when `--max` was not. */
function withOptionalFlags(flags: ClaimFlags, values: ClaimFlagValues): ClaimFlags {
	if (values.max === undefined) flags.maxDefaulted = true;
	if (values.label !== undefined) flags.label = values.label;
	if (values.headless) flags.headless = true;
	if (values.reclaimConfig !== undefined) flags.reclaim = values.reclaimConfig;
	if (values.golden === false) flags.golden = false;
	const slim: SlimLayers = {};
	if (values.slim !== undefined) slim.flag = values.slim;
	if (values.slimConfig !== undefined) slim.config = values.slimConfig;
	if (values.slimTopLevel !== undefined) slim.topLevel = values.slimTopLevel;
	if (Object.keys(slim).length > 0) flags.slim = slim;
	return flags;
}

/** Owner for this invocation: `--session`/hook id → CI → session env → the invoking shell (ppid). */
export function resolveOwner(ctx: CommandContext, sessionId?: string): Owner {
	return resolveOwnerOf(ctx, { pid: process.pid, ppid: process.ppid }, sessionId);
}

/** `resolveOwner` for given pids (tests); a shell that ran this warden in place stays the owner (`inPlaceShellOwner`). */
export function resolveOwnerOf(ctx: CommandContext, pids: { pid: number; ppid: number }, sessionId?: string): Owner {
	const ownerCtx: OwnerContext = { env: ctx.env, pid: pids.pid, ppid: pids.ppid, cwd: ctx.cwd };
	const git = readGitInfo(ctx.cwd, { cache: ctx.git });
	if (git) ownerCtx.git = git;
	if (sessionId) ownerCtx.sessionId = sessionId;
	return inPlaceShellOwner(detectOwner(ownerCtx), ownerCtx, {
		leasesOf: (o) => ctx.store().listLeasesByOwner(o),
		startedAt: (pid) => processStartedAt(pid, ctx.now()),
	});
}

/** Lookup-only owner for `--session S` (owner_key only uses the session id). */
export function sessionOwner(sessionId: string, cwd = ""): Owner {
	return { kind: "agent", sessionId, cwd };
}

/** User leases live as long as their shell; agent / CI leases rely on heartbeat + ttl. */
export function leasePidFor(owner: Owner): number | undefined {
	return owner.kind === "user" ? owner.pid : undefined;
}

/** Android `auto` profile → slug of the first AVD. */
export function resolveAutoProfile(avds: readonly string[]): Result<string> {
	const first = avds[0];
	return first
		? ok(profileSlug(first))
		: err("no Android AVDs found (`emulator -list-avds`) — create one or pass --profile");
}

/** Simulator's close setting, shared with every other warden process through the context's store. */
export function detachLockFor(ctx: CommandContext): DetachLock {
	return { store: ctx.store(), pid: process.pid, pidAlive: processAlive };
}

/** `hideSimWindows` deps from a command context: problems are yellow `warden: …` lines; a device the close shut down loses its resident helper. */
export function headlessDeps(ctx: CommandContext): HideDeps {
	return {
		exec: ctx.exec,
		warn: (line) => warn(ctx, `warden: ${line}`),
		onShutDown: stopHelperAfter(ctx),
		detachLock: detachLockFor(ctx),
	};
}

export type ClaimHideOptions = {
	/**
	 * Headless iOS: return once the windows are closed and hand the rest of the hide here, instead of
	 * awaiting it. The caller must not use a device in `start.down` before `start.settled` (it is being
	 * booted again), and awaits `settled` before it ends (that puts Simulator's close setting back).
	 */
	onHide?: (start: HideStart) => void;
	/** the platform the hide runs on (tests); defaults to `process.platform` */
	os?: NodeJS.Platform;
	/** polled while the claim waits (queue, pool): true ends it with `CLAIM_ABORTED` */
	abort?: () => boolean;
	/** groups the leases of one command's claims, so `WARDEN_MAX_PER_OWNER` counts the command once (default: this claim alone) */
	claimId?: string;
	/** `warden claim --idempotency-key`: a repeat by the same owner returns the earlier claim's leases */
	idempotencyKey?: string;
	/** the wait between two `lockState` reads while a physical iPhone is locked (tests; default: real time) */
	unlockSleep?: (ms: number) => Promise<void>;
	/** the wait between two checks while the claim is queued (tests; default: the claim's own 2 s) */
	pollMs?: number;
	/** wraps the claim's capacity reader when capacity is on (a relay caller's runner policy, `hosts/policy-claim.ts`) */
	capacity?: (deps: CapacityDeps) => CapacityDeps;
};

/**
 * The claimed devices this claim had to boot or create: the only ones whose Simulator.app window can
 * still be on its way. A device that was already running (`reuse`, not booted by the claim) keeps
 * the window — or the lack of one, when it booted headless — it had.
 */
export function bootedByClaim(outcome: Pick<ClaimOutcome, "claimed">): ClaimedDevice[] {
	return outcome.claimed.filter((c) => c.action !== "reuse" || c.lease.bootedByOwner === true);
}

/** Android `auto` profile → the first AVD; every other request as is. */
async function resolveRequest(ctx: CommandContext, request: DeviceRequest): AsyncResult<DeviceRequest> {
	const { profile: noCam, camera } = splitCameraProfile(request.profile);
	const { profile: base, biometrics } = splitBiometricProfile(noCam);
	if (request.physical || request.platform !== "android" || base !== "auto") return ok(request);
	const avds = await listAvds({ exec: ctx.exec, env: ctx.env });
	const profile = avds.success ? resolveAutoProfile(avds.data) : avds;
	return profile.success
		? ok({ ...request, profile: cameraProfile(biometricProfile(profile.data, biometrics), camera) })
		: profile;
}

/**
 * An id-less physical claim only picks from the allowlist (`WARDEN_PHYSICAL_IDS`, else `physical.allow` in
 * `warden.config.ts`). A config that cannot be read fails the claim: guessing could take a device the list excludes.
 */
export async function withPhysicalAllowlist(ctx: CommandContext, request: DeviceRequest): AsyncResult<DeviceRequest> {
	if (!request.physical || request.physical.ids !== undefined) return ok(request);
	let configAllow: string[] | undefined;
	if (parsePhysicalIds(ctx.env.WARDEN_PHYSICAL_IDS) === undefined) {
		// loaded here only: a plain claim never pays for the config loader
		const { findWardenConfig } = await import("@delacour/warden-core/builds/config");
		const found = findWardenConfig(ctx.cwd, undefined, ctx.env);
		if (!found.success) return err(`cannot read the physical-device allowlist from warden.config: ${found.error}`);
		configAllow = found.data?.config.physical?.allow;
	}
	return ok(applyPhysicalAllow(request, resolvePhysicalAllow(ctx.env, configAllow)));
}

/** `WARDEN_MAX_PER_OWNER` for `platform` (undefined = unlimited); a malformed value is an error before any lease. */
function ownerLimitOf(ctx: CommandContext, platform: Platform): Result<number | undefined> {
	const parsed = parseOwnerLimit(ctx.env.WARDEN_MAX_PER_OWNER);
	return parsed.success ? ok(limitFor(parsed.data, platform)) : parsed;
}

/** The provider options of an iOS claim (slim profile, physical, named phones); none for Android. */
function providerOptions(request: DeviceRequest, slim: SlimProfile | false, golden: false | undefined) {
	if (request.platform !== "ios") return {};
	return {
		slim,
		...(golden === false ? { golden } : {}),
		physical: request.physical !== undefined,
		...(request.physical?.ids ? { namedPhysical: request.physical.ids } : {}),
	};
}

/** How long a locked iPhone is waited for: never with `--wait 0`; the claim's abort and test sleep pass through. */
function unlockOptions(flags: ClaimFlags, options: ClaimHideOptions) {
	return {
		noWait: flags.waitMs === 0,
		...(options.abort ? { abort: options.abort } : {}),
		...(options.unlockSleep ? { sleep: options.unlockSleep } : {}),
	};
}

/** The pool size of a claim whose `--max` was not given and capacity limits are off: no cap. */
export const UNCAPPED_POOL = Number.MAX_SAFE_INTEGER;

/**
 * A defaulted `--max` (cores / 4, a host-spec figure) is dropped when capacity limits are off, and grows to
 * what the host's capacity budget has room for when they are on. A `--max` the user gave (flag or config) stays.
 */
export function resolveDefaultMax(
	request: DeviceRequest,
	capacity: Awaited<ReturnType<typeof buildCapacityDeps>>,
	flags: Pick<ClaimFlags, "maxDefaulted">
): DeviceRequest {
	if (!flags.maxDefaulted) return request;
	if (!capacity) return { ...request, max: UNCAPPED_POOL };
	const room = maxConcurrent(request.platform, capacity.budget, capacity.config);
	return { ...request, max: Math.max(request.max, room) };
}

/** The optional `claimDevices` inputs: owner limit, claim id / idempotency key, label, pid, abort, poll, capacity. */
function optionalClaimInputs(
	ownerLimit: number | undefined,
	flags: ClaimFlags,
	pid: number | undefined,
	options: ClaimHideOptions,
	capacity: Awaited<ReturnType<typeof buildCapacityDeps>>
) {
	return {
		...(ownerLimit !== undefined ? { ownerLimit } : {}),
		...(options.claimId !== undefined ? { claimId: options.claimId } : {}),
		...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
		...(flags.label !== undefined ? { label: flags.label } : {}),
		...(pid !== undefined ? { pid } : {}),
		...(options.abort ? { abort: options.abort } : {}),
		...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
		...(capacity ? { capacity } : {}),
	};
}

/**
 * Run a device claim with the context's store + provider; iOS claims then tile the sims' windows (headless: close them; see `options.onHide`).
 * The awaits stay inline here: the claim's await sequence is what an early warm-up races against.
 */
export async function claimWithFlags(
	ctx: CommandContext,
	owner: Owner,
	flags: ClaimFlags,
	pid: number | undefined,
	options: ClaimHideOptions = {}
): AsyncResult<ClaimOutcome> {
	const ownerLimit = ownerLimitOf(ctx, flags.request.platform);
	if (!ownerLimit.success) return ownerLimit;
	const resolved = await resolveRequest(ctx, flags.request);
	if (!resolved.success) return resolved;
	const allowed = await withPhysicalAllowlist(ctx, resolved.data);
	if (!allowed.success) return allowed;
	const priority = resolvePriority(flags, ctx.env);
	if (!priority.success) return priority;
	// a locked iPhone is waited for here, before any lease: nothing is held (or queued) while the person unlocks it
	if (allowed.data.physical !== undefined && allowed.data.platform === "ios") {
		const unlocked = await awaitPhonesUnlocked(ctx, owner, allowed.data, unlockOptions(flags, options));
		if (!unlocked.success) return unlocked;
	}
	const built = await buildCapacityDeps(ctx, owner);
	const capacity = built && options.capacity ? options.capacity(built) : built;
	const request = resolveDefaultMax(allowed.data, capacity, flags);
	const slim = resolveSlim({ ...flags.slim, env: ctx.env });
	if (!slim.success) return slim;
	const outcome = await claimDevices({
		store: ctx.store(),
		provider: providerFor(request.platform, ctx, owner, providerOptions(request, slim.data, flags.golden)),
		...(request.platform === "ios" ? { slim: slim.data !== false } : {}),
		owner,
		request,
		ttlMs: flags.ttlMs,
		now: ctx.now,
		pidAlive: processAlive,
		waitMs: flags.waitMs,
		priority: priority.data,
		orphans: { exec: ctx.exec, env: ctx.env },
		log: (line) => ctx.err(`warden: ${line}`),
		...optionalClaimInputs(ownerLimit.data, flags, pid, options, capacity),
	});
	if (outcome.success && request.platform === "ios" && !request.physical) {
		await slimReusedBooted(ctx, outcome.data, slim.data);
		await settleIosWindows(ctx, outcome.data, flags, options);
	}
	return outcome;
}

/**
 * Sims this claim found already booted (so the provider never saw them boot) and that warden knows
 * but never slimmed: slim them live now. Best effort; devices warden has no record of (foreign) are left alone.
 */
async function slimReusedBooted(ctx: CommandContext, outcome: ClaimOutcome, slim: SlimProfile | false): Promise<void> {
	if (slim === false) return;
	const booted = new Set(bootedByClaim(outcome).map((c) => c.device.id));
	const records = new Map(
		ctx
			.store()
			.listDevices("ios")
			.map((r) => [r.id, r])
	);
	for (const { device } of outcome.claimed) {
		const record = records.get(device.id);
		if (booted.has(device.id) || !record || record.slimmedAt !== undefined || isGoldenName(record.name)) continue;
		const res = await slimSimulator(ctx.exec, device.id, { profile: slim });
		if (res.success) ctx.store().setSlimmed("ios", device.id, ctx.now());
		else warn(ctx, `warden: ${device.name} could not be slimmed: ${res.error}`);
	}
}

/** Call for a `--no-slim` claim (outside any spinner): a claimed sim that is slimmed gets the restore hint. */
export function hintSlimmed(ctx: CommandContext, outcome: ClaimOutcome): void {
	const records = new Map(
		ctx
			.store()
			.listDevices("ios")
			.map((r) => [r.id, r])
	);
	for (const { device } of outcome.claimed) {
		if (records.get(device.id)?.slimmedAt === undefined) continue;
		ctx.err(`warden claim: ${device.name} is slimmed; warden sim slim ${device.id} --restore re-enables its daemons`);
	}
}

/** After an iOS claim: headless closes the sims' windows (handing the rest to `onHide` when given); otherwise tile them. */
async function settleIosWindows(
	ctx: CommandContext,
	outcome: ClaimOutcome,
	flags: ClaimFlags,
	options: ClaimHideOptions
): Promise<void> {
	const sims = outcome.claimed.map((c) => ({ udid: c.device.id, name: c.device.name }));
	const deps = options.os === undefined ? headlessDeps(ctx) : { ...headlessDeps(ctx), os: options.os };
	if (flags.headless && options.onHide) options.onHide(await startHideSimWindows(deps, sims));
	else if (flags.headless) await hideSimWindows(deps, sims);
	else {
		const booted = bootedByClaim(outcome).map((c) => ({ udid: c.device.id, name: c.device.name }));
		const windowDeps = options.os === undefined ? ctx : { exec: ctx.exec, env: ctx.env, os: options.os };
		const opened = await openDeviceHubWindows(windowDeps, booted);
		await autoArrangeSimWindows(
			windowDeps,
			booted.map((s) => s.name),
			opened,
			(missing) =>
				openDeviceHubWindows(
					windowDeps,
					booted.filter((s) => missing.includes(s.name))
				)
		);
	}
}

/** JSON shape of claimed devices, shared by `claim` and `run`. */
export function claimedJson(outcome: ClaimOutcome) {
	return outcome.claimed.map((c) => ({
		leaseId: c.lease.id,
		platform: c.device.platform,
		udid: c.device.id,
		name: c.device.name,
		action: c.action,
		ttlMs: c.lease.ttlMs,
		...(c.lease.resource.kind === "device" && c.lease.resource.physical ? { physical: c.lease.resource.physical } : {}),
		...(c.lease.label !== undefined ? { label: c.lease.label } : {}),
	}));
}
