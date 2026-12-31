/**
 * Side-effect half of golden simulators (see `golden.ts`): build, reuse, clone, prune. All work on
 * goldens runs under one machine-wide warden lease (`golden:ios`), so a build, clone or prune in one
 * process never races another — a clone never sees a half-built or deleted golden.
 */
import { existsSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";
import { withBuildLock } from "../builds/lock";
import { type Exec, type ExecOptions, execError } from "../exec";
import type { PidAlive } from "../liveness";
import { plistBool } from "../plist";
import { execWithin, realTimer, type Timer } from "../providers/health";
import { IOS_TIMEOUTS, lookupCreateTarget, timedOutError } from "../providers/ios";
import { createAcceptingRuntime } from "../providers/sim-create";
import { parseAllSims, type SimctlSim } from "../sims/list";
import type { Store } from "../store";
import type { Owner } from "../types";
import { readXcode } from "../xcode";
import { onCi } from "./android-snapshot-pending";
import {
	GOLDEN_PREFIX,
	GOLDEN_RECIPE,
	type GoldenInputs,
	goldenKey,
	goldenName,
	isSettled,
	migrationDone,
	olderRecipeNames,
	planGolden,
	wipName,
} from "./golden";

export const GOLDEN_LOCK_KEY = "golden:ios";

export type GoldenTiming = {
	bootTimeoutMs: number;
	migrationPollMs: number;
	migrationMaxMs: number;
	settleIntervalMs: number;
	settleMaxMs: number;
	maxCpu: number;
	window: number;
	/** the build's own shutdown, of a simulator that may still be busy */
	shutdownMs: number;
	lockWaitMs: number;
};

/** Settle: <40 % CPU over 3 × 10 s, capped at 5 min (salient SAL-GOLDEN measurements). */
export const DEFAULT_GOLDEN_TIMING: GoldenTiming = {
	bootTimeoutMs: 15 * 60_000,
	migrationPollMs: 5_000,
	migrationMaxMs: 15 * 60_000,
	settleIntervalMs: 10_000,
	settleMaxMs: 5 * 60_000,
	maxCpu: 40,
	window: 3,
	// a 3-core runner's unsettled sim outran the 60 s of any other shutdown in 3 of 6 builds, and the build was thrown away
	shutdownMs: 5 * 60_000,
	lockWaitMs: 40 * 60_000,
};

/**
 * A small CI runner (3 cores on GitHub's hosted Macs) never settles a golden, so it always pays the whole wait. Clones
 * of one capped at 90 s booted and launched an app as fast as clones of one that waited 300 s (golden-settle.yml).
 */
const SMALL_CI = { maxCores: 3, settleMaxMs: 90_000 };

/** Waiters on the golden lock retry this often: clones hold it for seconds, not the builds' minutes (16-6). */
export const GOLDEN_LOCK_POLL_MS = 200;
/** `xcode-select` / `plutil` / `xcodebuild -version` reads of the Xcode build (16-11). */
const XCODE_READ_TIMEOUT_MS = 30_000;
/** The host-side `plutil` write of the golden recipe: a local file edit, never slow. */
const PLIST_WRITE_TIMEOUT_MS = 30_000;

export type GoldenDeps = {
	exec: Exec;
	store: Store;
	owner: Owner;
	/** pid recorded on the golden lock */
	pid: number;
	env: Record<string, string | undefined>;
	now: () => number;
	pidAlive: PidAlive;
	sleep: (ms: number) => Promise<void>;
	log?: (line: string) => void;
	/** a claim is waiting on this build: say how to prewarm it (off for `warden golden ensure`, which is the prewarm) */
	prewarmHint?: boolean;
	/** the simulator a build has just created, for a caller that may have to end before the build does */
	onWip?: (udid: string) => void;
	timing?: Partial<GoldenTiming>;
	/** cores of this machine (default: `os.availableParallelism`) */
	cores?: number;
	/** bounds every simctl / Xcode call (default: real timers) */
	timer?: (ms: number) => Timer;
};

export type GoldenTarget = GoldenInputs & { profile: string };
/** `unsettled`: still busy when its build's settle wait ran out; usable on this machine, never exported. */
export type EnsuredGolden = { udid: string; name: string; built: boolean; unsettled?: true };
export type ClonedDevice = { udid: string; name: string; golden: string; runtimeId: string };

/** Run `cmd`; with `timeoutMs`, a call still running then is an error (and the process is killed). */
async function run(deps: GoldenDeps, cmd: string[], timeoutMs?: number): AsyncResult<string> {
	const result =
		timeoutMs === undefined
			? await deps.exec(cmd)
			: await execWithin({ exec: deps.exec, timer: deps.timer ?? realTimer }, cmd, timeoutMs);
	if (result === undefined) return err(timedOutError(cmd, timeoutMs ?? 0));
	return result.exitCode === 0 ? ok(result.stdout) : err(execError(cmd, result));
}

export const simctl = (deps: GoldenDeps, args: string[], timeoutMs?: number) =>
	run(deps, ["xcrun", "simctl", ...args], timeoutMs);

function timing(deps: GoldenDeps): GoldenTiming {
	const small = onCi(deps.env) && (deps.cores ?? availableParallelism()) <= SMALL_CI.maxCores;
	return {
		...DEFAULT_GOLDEN_TIMING,
		...(small ? { settleMaxMs: SMALL_CI.settleMaxMs } : {}),
		...deps.timing,
	};
}

export const log = (deps: GoldenDeps, line: string) => deps.log?.(`golden: ${line}`);

/**
 * `simctl create` the wip device a golden is built or imported into, asking again while a listed runtime
 * still refuses new devices (`Invalid runtime`, see `createAcceptingRuntime`). Returns its udid.
 */
export async function createWip(deps: GoldenDeps, target: GoldenTarget, key: string): AsyncResult<string> {
	const created = await createAcceptingRuntime(
		() =>
			simctl(
				deps,
				["create", wipName(target.profile, key), target.deviceType, target.runtimeId],
				IOS_TIMEOUTS.createMs
			),
		target.runtimeId,
		{ now: deps.now, sleep: deps.sleep, log: (line) => log(deps, line) }
	);
	return created.success ? ok(created.data.trim()) : created;
}

/**
 * The selected Xcode's build (`17F113`): `DEVELOPER_DIR` first, else `xcode-select` (see `readXcode`).
 * Every spawn is bounded: a timeout reads as exit 124 so `readXcode` falls through or fails.
 */
async function readXcodeBuild(deps: GoldenDeps): AsyncResult<string> {
	const timed: Exec = async (cmd, opts) => {
		const within = {
			exec: (c: readonly string[], o?: ExecOptions) => deps.exec(c, { ...opts, ...o }),
			timer: deps.timer ?? realTimer,
		};
		const result = await execWithin(within, cmd, XCODE_READ_TIMEOUT_MS);
		return result ?? { exitCode: 124, stdout: "", stderr: `timed out after ${XCODE_READ_TIMEOUT_MS} ms` };
	};
	const xcode = await readXcode(timed, deps.env);
	return xcode.success ? ok(xcode.data.build) : xcode;
}

/** Per exec (so per process in the CLI, per fake host in tests): profile + runtime → the target read in flight or done. */
const targetMemo = new WeakMap<Exec, Map<string, Promise<Result<GoldenTarget>>>>();

/**
 * Xcode build + the device type / runtime `simctl create` would use for this profile. Memoised per
 * process (16-6): every clone of one claim would read the same thing. A failed read is not kept.
 */
export function readGoldenTarget(deps: GoldenDeps, profile: string, runtime?: string): AsyncResult<GoldenTarget> {
	let memo = targetMemo.get(deps.exec);
	if (!memo) {
		memo = new Map();
		targetMemo.set(deps.exec, memo);
	}
	const key = `${profile}\0${runtime ?? ""}`;
	const known = memo.get(key);
	if (known) return known;
	const read = readTarget(deps, profile, runtime);
	memo.set(key, read);
	void read.then((result) => {
		if (!result.success) memo.delete(key);
	});
	return read;
}

async function readTarget(deps: GoldenDeps, profile: string, runtime?: string): AsyncResult<GoldenTarget> {
	const [target, xcodeBuild] = await Promise.all([
		lookupCreateTarget(deps.exec, profile, runtime, deps.timer),
		readXcodeBuild(deps),
	]);
	if (!target.success) return target;
	if (!xcodeBuild.success) return xcodeBuild;
	return ok({
		profile,
		xcodeBuild: xcodeBuild.data,
		runtimeId: target.data.runtime.identifier,
		runtimeBuild: target.data.runtime.build ?? target.data.runtime.version,
		deviceType: target.data.type.identifier,
	});
}

export async function allSims(deps: GoldenDeps): AsyncResult<SimctlSim[]> {
	const out = await simctl(deps, ["list", "devices", "-j"], IOS_TIMEOUTS.listMs);
	return out.success ? parseAllSims(out.data) : out;
}

/** `~/Library/Developer/CoreSimulator/Devices/<udid>`: the device's dir in the default device set. */
export function simDeviceDir(env: Record<string, string | undefined>, udid: string): string {
	return join(env.HOME ?? "~", "Library/Developer/CoreSimulator/Devices", udid);
}

export async function readMigration(deps: GoldenDeps, udid: string): Promise<string> {
	const plist = join(simDeviceDir(deps.env, udid), "data/Library/Preferences/com.apple.migration.plist");
	const out = await run(deps, ["plutil", "-convert", "json", "-o", "-", plist]);
	return out.success ? out.data : "";
}

/**
 * Beside `data/` in a golden that never settled. A claim builds the golden and `warden golden export` reuses it in
 * another process, so the mark lives on disk. Only a rebuild clears it: the dir goes with the device.
 */
const UNSETTLED_MARK = "warden-golden-unsettled";

function markUnsettled(deps: GoldenDeps, udid: string): void {
	const dir = simDeviceDir(deps.env, udid);
	if (!existsSync(dir)) return;
	try {
		writeFileSync(join(dir, UNSETTLED_MARK), "");
	} catch {
		// best effort: without the mark a later export of this golden is not refused
	}
}

const isUnsettled = (deps: GoldenDeps, udid: string): boolean =>
	existsSync(join(simDeviceDir(deps.env, udid), UNSETTLED_MARK));

/**
 * `AutomationEnabled` as written on disk in the device's Accessibility preferences, read on the host: shows that
 * a shut-down golden holds it, whether the build or an older warden wrote it.
 */
export async function hasAutomationEnabled(deps: GoldenDeps, udid: string): Promise<boolean> {
	const plist = join(simDeviceDir(deps.env, udid), "data/Library/Preferences/com.apple.Accessibility.plist");
	const out = await run(deps, ["plutil", "-extract", "AutomationEnabled", "raw", "-o", "-", plist]);
	return out.success && plistBool(out.data) === true;
}

/** `bootstatus -b` can return mid-migration: wait on the migration's own record. */
async function waitMigrated(deps: GoldenDeps, udid: string, runtimeBuild: string): AsyncResult<void> {
	const t = timing(deps);
	const deadline = deps.now() + t.migrationMaxMs;
	while (!migrationDone(await readMigration(deps, udid), runtimeBuild)) {
		if (deps.now() >= deadline)
			return err(`${udid}: data migration did not finish in ${t.migrationMaxMs / 60_000} min`);
		await deps.sleep(t.migrationPollMs);
	}
	return ok(undefined);
}

/** Summed %CPU of `rootPids` and all their descendants. */
function treeCpu(rows: Array<{ pid: number; ppid: number; pcpu: number }>, rootPids: number[]): number {
	const inTree = new Set(rootPids);
	let grew = true;
	while (grew) {
		grew = false;
		for (const row of rows) {
			if (!inTree.has(row.pid) && inTree.has(row.ppid)) {
				inTree.add(row.pid);
				grew = true;
			}
		}
	}
	return rows.filter((row) => inTree.has(row.pid)).reduce((sum, row) => sum + row.pcpu, 0);
}

/** No GUI launchd session (EAS worker, ssh, CI): find the sim's `launchd_sim` by udid in the process table instead. */
async function simCpuFromPs(deps: GoldenDeps, udid: string): Promise<number | undefined> {
	const ps = await run(deps, ["ps", "-axo", "pid=,ppid=,pcpu=,command="]);
	if (!ps.success) return undefined;
	const rows = ps.data.split("\n").flatMap((line) => {
		const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/.exec(line);
		return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), pcpu: Number(m[3]), command: m[4] ?? "" }] : [];
	});
	const roots = rows.filter((row) => row.command.includes("launchd_sim") && row.command.includes(udid));
	return treeCpu(
		rows,
		roots.map((row) => row.pid)
	);
}

/**
 * Summed %CPU of every process under this simulator's `launchd_sim`; undefined when the device is not
 * running. Probe order: `launchctl list` row (GUI session) → if absent, `simctl list` confirms the device
 * is booted (Shutdown or missing = stopped) → CPU from `ps` by the udid on `launchd_sim`'s command line.
 * A booted device with no `launchd_sim` visible reads as 0 % (settled): nothing to wait for.
 */
export async function simCpu(deps: GoldenDeps, udid: string): Promise<number | undefined> {
	const list = await run(deps, ["launchctl", "list"]);
	const row = list.success
		? list.data
				.split("\n")
				.map((line) => line.split("\t"))
				.find((cols) => cols[2] === `com.apple.CoreSimulator.SimDevice.${udid}`)
		: undefined;
	const pid = Number(row?.[0]);
	if (!Number.isInteger(pid) || pid <= 0) {
		const sims = await allSims(deps);
		if (!sims.success || sims.data.find((sim) => sim.udid === udid)?.state !== "Booted") return undefined;
		return (await simCpuFromPs(deps, udid)) ?? 0;
	}
	const ps = await run(deps, ["ps", "-axo", "ppid=,pcpu="]);
	if (!ps.success) return undefined;
	let cpu = 0;
	for (const line of ps.data.split("\n")) {
		const [ppid, pcpu] = line.trim().split(/\s+/).map(Number);
		if (ppid === pid) cpu += pcpu ?? 0;
	}
	return cpu;
}

/**
 * A fresh device keeps working for minutes after boot; shut the golden down at rest. Timeout is logged, not fatal:
 * `false` marks the golden unsettled, so it is used here but never exported.
 */
async function waitSettled(deps: GoldenDeps, udid: string): AsyncResult<boolean> {
	const t = timing(deps);
	const samples: number[] = [];
	const deadline = deps.now() + t.settleMaxMs;
	while (deps.now() < deadline) {
		await deps.sleep(t.settleIntervalMs);
		const cpu = await simCpu(deps, udid);
		if (cpu === undefined) return err(`${udid} stopped while settling`);
		samples.push(cpu);
		if (isSettled(samples, t)) return ok(true);
	}
	log(
		deps,
		`not settled after ${t.settleMaxMs / 1000}s (last ${samples.slice(-t.window).join(", ")}% CPU) — using it anyway`
	);
	return ok(false);
}

/** Shutdown, delete and rename: quick CoreSimulator calls, bounded like a shutdown. */
export const MUTATE_TIMEOUT_MS = IOS_TIMEOUTS.shutdownMs;

export async function discard(deps: GoldenDeps, udid: string): Promise<void> {
	await simctl(deps, ["shutdown", udid], MUTATE_TIMEOUT_MS);
	await simctl(deps, ["delete", udid], MUTATE_TIMEOUT_MS);
}

/**
 * Recipe 2 (16-7): the driver's `AutomationEnabled` preference lives under `data/`, which `simctl clone`
 * copies, so writing it once here saves every fresh clone the in-sim `defaults write` on its first open.
 * Written on the host into the shut-down golden's plist, not with `simctl spawn defaults write`: on the iOS 27
 * runtime that spawn never returned on a CI runner (30 s timeout), and with no cfprefsd running a file write persists.
 * Existing keys are kept; a missing plist is created first.
 */
export async function writeAutomationEnabled(deps: GoldenDeps, udid: string): AsyncResult<void> {
	const plist = join(simDeviceDir(deps.env, udid), "data/Library/Preferences/com.apple.Accessibility.plist");
	const replace = ["plutil", "-replace", "AutomationEnabled", "-bool", "true", plist];
	let written = await run(deps, replace, PLIST_WRITE_TIMEOUT_MS);
	if (!written.success) {
		const created = await run(deps, ["plutil", "-create", "binary1", plist], PLIST_WRITE_TIMEOUT_MS);
		if (!created.success) return created;
		written = await run(deps, replace, PLIST_WRITE_TIMEOUT_MS);
	}
	return written.success ? ok(undefined) : written;
}

/** Boot, migrate, settle, shut down, write `AutomationEnabled` on the host, then check both on disk. `ok(settled)`. */
async function buildSteps(deps: GoldenDeps, target: GoldenTarget, udid: string): AsyncResult<boolean> {
	const t = timing(deps);
	let settled = true;
	const steps: Array<() => AsyncResult<unknown>> = [
		() => simctl(deps, ["boot", udid], IOS_TIMEOUTS.bootMs),
		() => simctl(deps, ["bootstatus", udid, "-b"], t.bootTimeoutMs),
		() => waitMigrated(deps, udid, target.runtimeBuild),
		async () => {
			const waited = await waitSettled(deps, udid);
			if (waited.success) settled = waited.data;
			return waited;
		},
		() => simctl(deps, ["shutdown", udid], t.shutdownMs),
		() => writeAutomationEnabled(deps, udid),
	];
	for (const step of steps) {
		const result = await step();
		if (!result.success) return result;
	}
	if (!migrationDone(await readMigration(deps, udid), target.runtimeBuild)) {
		return err(`${udid}: migration record missing after shutdown — not promoting it`);
	}
	if (!(await hasAutomationEnabled(deps, udid))) {
		return err(`${udid}: AutomationEnabled missing after shutdown — not promoting it`);
	}
	return ok(settled);
}

/** create `-wip` → boot → migration done → settled → shutdown → verify → rename. The wip is deleted on failure. */
async function buildGolden(deps: GoldenDeps, target: GoldenTarget, key: string): AsyncResult<EnsuredGolden> {
	const started = deps.now();
	const name = goldenName(target.profile, key);
	if (deps.prewarmHint) {
		log(
			deps,
			`building golden for ${target.profile} (first claim of this profile, ~5 min); prewarm with: warden golden ensure --profile ${target.profile}`
		);
	}
	log(
		deps,
		`building ${name} (${target.deviceType.split(".").pop()}, ${target.runtimeId.split(".").pop()}) — one-time first boot, a few minutes`
	);
	const created = await createWip(deps, target, key);
	if (!created.success) return created;
	const udid = created.data;
	deps.onWip?.(udid);
	const built = await buildSteps(deps, target, udid);
	if (!built.success) {
		await discard(deps, udid);
		return built;
	}
	const renamed = await simctl(deps, ["rename", udid, name], MUTATE_TIMEOUT_MS);
	if (!renamed.success) {
		await discard(deps, udid);
		return renamed;
	}
	if (!built.data) markUnsettled(deps, udid);
	log(deps, `${name} ready in ${Math.round((deps.now() - started) / 1000)}s`);
	return ok({ udid, name, built: true, ...(built.data ? {} : { unsettled: true as const }) });
}

export async function deleteSims(deps: GoldenDeps, sims: SimctlSim[]): AsyncResult<SimctlSim[]> {
	for (const sim of sims) {
		log(deps, `deleting ${sim.name} (${sim.udid})`);
		await simctl(deps, ["shutdown", sim.udid], MUTATE_TIMEOUT_MS);
		const deleted = await simctl(deps, ["delete", sim.udid], MUTATE_TIMEOUT_MS);
		if (!deleted.success) return deleted;
	}
	return ok(sims);
}

/** Caller holds the golden lock. */
export async function ensureLocked(deps: GoldenDeps, target: GoldenTarget): AsyncResult<EnsuredGolden> {
	const key = goldenKey(target);
	const sims = await allSims(deps);
	if (!sims.success) return sims;
	// an older warden version on this machine may still clone its recipe's golden of this target: keep it
	const plan = planGolden(sims.data, target.profile, key, olderRecipeNames(target.profile, target));
	const pruned = await deleteSims(deps, plan.stale);
	if (!pruned.success) return pruned;
	if (plan.kind === "create") return buildGolden(deps, target, key);
	if (plan.sim.state !== "Shutdown") await simctl(deps, ["shutdown", plan.sim.udid], MUTATE_TIMEOUT_MS);
	if (!migrationDone(await readMigration(deps, plan.sim.udid), target.runtimeBuild)) {
		log(deps, `${plan.sim.name} never finished its data migration — rebuilding`);
		await discard(deps, plan.sim.udid);
		return buildGolden(deps, target, key);
	}
	if (!(await hasAutomationEnabled(deps, plan.sim.udid))) {
		log(deps, `${plan.sim.name} has no AutomationEnabled — rebuilding`);
		await discard(deps, plan.sim.udid);
		return buildGolden(deps, target, key);
	}
	const unsettled = isUnsettled(deps, plan.sim.udid) ? { unsettled: true as const } : {};
	return ok({ udid: plan.sim.udid, name: plan.sim.name, built: false, ...unsettled });
}

export function lockDeps(deps: GoldenDeps) {
	return {
		...deps,
		waitMs: timing(deps).lockWaitMs,
		pollMs: GOLDEN_LOCK_POLL_MS,
		log: (line: string) => log(deps, line),
	};
}

/** The golden for this Xcode + runtime + device type, built on first use (minutes, once). */
export async function ensureGolden(deps: GoldenDeps, profile: string, runtime?: string): AsyncResult<EnsuredGolden> {
	const target = await readGoldenTarget(deps, profile, runtime);
	if (!target.success) return target;
	return withBuildLock(lockDeps(deps), GOLDEN_LOCK_KEY, () => ensureLocked(deps, target.data));
}

/** `simctl clone` the golden to `name`; held under the lock so the golden can't be booted, rebuilt or deleted mid-clone. */
export async function cloneFromGolden(
	deps: GoldenDeps,
	profile: string,
	runtime: string | undefined,
	name: string
): AsyncResult<ClonedDevice> {
	const target = await readGoldenTarget(deps, profile, runtime);
	if (!target.success) return target;
	return withBuildLock(lockDeps(deps), GOLDEN_LOCK_KEY, async () => {
		const golden = await ensureLocked(deps, target.data);
		if (!golden.success) return golden;
		const cloned = await simctl(deps, ["clone", golden.data.udid, name], IOS_TIMEOUTS.cloneMs);
		if (!cloned.success) return cloned;
		const udid = cloned.data.trim();
		if (!udid) return err(`simctl clone ${golden.data.name} ${name}: no udid returned`);
		return ok({ udid, name, golden: golden.data.name, runtimeId: target.data.runtimeId });
	});
}

/** `warden-golden-<profile>-<key>[-r<recipe>][-wip]` → profile. */
export function goldenProfile(name: string): string | undefined {
	return new RegExp(`^${GOLDEN_PREFIX}-(.+)-[0-9a-f]{10}(-r\\d+)?(-wip)?$`).exec(name)?.[1];
}

/** Not a newer recipe's golden (another warden version's): `-r<recipe>` at most ours, no suffix being recipe 1. */
function notNewer(sim: SimctlSim): boolean {
	return Number(/-r(\d+)(-wip)?$/.exec(sim.name)?.[1] ?? 1) <= GOLDEN_RECIPE;
}

/** Every golden on the machine (all runtimes, including unavailable). */
export async function listGoldens(deps: GoldenDeps): AsyncResult<SimctlSim[]> {
	const sims = await allSims(deps);
	return sims.success ? ok(sims.data.filter((s) => goldenProfile(s.name) !== undefined)) : sims;
}

/**
 * Delete stale goldens (not current for their profile's latest runtime, older recipes included), or
 * every golden with `all`. A newer recipe's golden (another warden version's) is kept without `all`.
 */
export async function pruneGoldens(
	deps: GoldenDeps,
	opts: { all: boolean; cautious?: boolean }
): AsyncResult<SimctlSim[]> {
	return withBuildLock(lockDeps(deps), GOLDEN_LOCK_KEY, async () => {
		const goldens = await listGoldens(deps);
		if (!goldens.success) return goldens;
		if (opts.all) return deleteSims(deps, goldens.data);
		const stale: SimctlSim[] = [];
		const profiles = new Set(goldens.data.flatMap((s) => goldenProfile(s.name) ?? []));
		for (const profile of profiles) {
			const target = await readGoldenTarget(deps, profile);
			const mine = goldens.data.filter((s) => goldenProfile(s.name) === profile);
			// cautious (gc): an unreadable target may be a transient simctl failure, not a removed runtime: keep its goldens
			if (!target.success && opts.cautious) continue;
			stale.push(...(target.success ? planGolden(mine, profile, goldenKey(target.data)).stale : mine.filter(notNewer)));
		}
		return deleteSims(deps, stale);
	});
}
