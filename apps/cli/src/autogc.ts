import { spawn } from "node:child_process";
import { cacheCap, cacheTotal } from "@delacour/warden-core/builds/prune";
import { DEFAULT_IDLE_MS } from "@delacour/warden-core/config.defaults";
import { androidSnapshotsDue } from "@delacour/warden-core/golden/android-snapshot-pending";
import { HOST_OWNER_ENV } from "@delacour/warden-core/hosts/registry";
import { isLeaseAlive, type PidAlive, processAlive } from "@delacour/warden-core/liveness";
import { ephemeralEnabled } from "@delacour/warden-core/shutdown-policy";
import { isElsewhere } from "@delacour/warden-core/types";
import { warmEnabled } from "@delacour/warden-core/warm-pool";
import type { CommandContext } from "./context";
import { goldenPruneDue } from "./golden-prune";

/** Background `warden gc` is considered at most this often, machine-wide. */
export const AUTO_GC_INTERVAL_MS = 10 * 60_000;
/** store meta key holding when auto-gc was last considered (the throttle) */
export const AUTO_GC_META_KEY = "auto_gc_checked_at";
/** the same for the pass that boots nothing (`noBoot`): members' claims must not put off the full one */
export const AUTO_GC_NO_BOOT_META_KEY = "auto_gc_no_boot_checked_at";
/** store meta key `warden gc` stamps after an ephemeral sim sweep; absent = sims an older warden left may be on disk */
export const EPHEMERAL_SWEPT_META_KEY = "ephemeral_swept_at";
/** The background pass yields to the run that started it. */
const NICENESS = "10";

/** `nice -n 10` when this machine has `nice`, else nothing: the pass then runs at normal priority. */
export function niceCommand(which: (cmd: string) => string | null | undefined = Bun.which): string[] {
	return which("nice") ? ["nice", "-n", NICENESS] : [];
}

/** argv that re-runs this warden: the compiled binary, or `bun <cli.ts>` from source. */
export function selfCommand(): string[] {
	return Bun.main.startsWith("/$bunfs/") ? [process.execPath] : [process.execPath, Bun.main];
}

/** `WARDEN_BACKGROUND=0` turns off every detached worker (auto-gc, SessionEnd shutdown) — work then runs inline or not at all. */
export function backgroundAllowed(env: Record<string, string | undefined>): boolean {
	return env.WARDEN_BACKGROUND !== "0";
}

/** Fire-and-forget: detached, no stdio, never awaited — outlives the hook that started it. */
export function spawnDetached(cmd: string[], env: Record<string, string | undefined>): void {
	const [bin, ...args] = cmd;
	if (!bin) return;
	const child = spawn(bin, args, { detached: true, stdio: "ignore", env });
	child.on("error", () => {
		// the binary vanished or cannot run: nothing to reap now, the next interval tries again
	});
	child.unref();
}

/**
 * Start `warden __far-release` in the background when an expired lease on another host's device, or a hosted one, is
 * still to be released there: dropped by the claim that just ran, left by a try that failed, or not dropped yet. Not
 * throttled like gc (such a device may cost money while it waits; a failed try has its own backoff) and not switched off
 * with it. Call it after a claim has recorded its leases: a host can hand a repeat claim the very lease that expired
 * here. It runs as this machine, whose hosts and login these are. Never throws: the claim it follows has succeeded.
 */
export function kickFarReleases(
	ctx: CommandContext,
	self: string[] = selfCommand(),
	run: (cmd: string[], env: Record<string, string | undefined>) => void = spawnDetached,
	opts: { nice?: string[]; pidAlive?: PidAlive } = {}
): void {
	if (!backgroundAllowed(ctx.env)) return;
	try {
		const store = ctx.store();
		const now = ctx.now();
		const pidAlive = opts.pidAlive ?? processAlive;
		const expired = () => store.listLeases().some((l) => isElsewhere(l.resource) && !isLeaseAlive(l, now, pidAlive));
		if (store.farReleasesDue(now) === 0 && !expired()) return;
		const env = { ...process.env, ...ctx.env };
		delete env[HOST_OWNER_ENV];
		run([...(opts.nice ?? niceCommand()), ...self, "__far-release"], env);
	} catch {
		// still recorded: the next claim, gc or runner start tries again
	}
}

/**
 * Kick off `nice -n 10 warden gc --quiet` when there is something for it to do: at most once per
 * `AUTO_GC_INTERVAL_MS` (the throttle is kept in the store, so every hook/claim across every
 * process shares it) it looks at the store: a lease whose owner died, a warden device that went
 * idle since the last pass, a build cache over its cap (one `SUM` over the builds table), or an AVD a claim
 * cold-booted for want of a quick-boot snapshot (not under `CI`), or ephemeral sims on and never swept on this machine
 * (`EPHEMERAL_SWEPT_META_KEY`: the backlog of shut-down sims an older warden kept), or a day since gc last pruned stale
 * goldens (`goldenPruneDue`). Nothing there, nothing is spawned (a pass is a full warden process,
 * ~100 MB). This is what reaps sims left behind by sessions that died without a SessionEnd: their
 * leases go stale, gc shuts them down. `WARDEN_AUTO_GC=0` disables. The child gets the context's
 * env, so it gcs the same `WARDEN_HOME`.
 *
 * `noBoot`: `gc --no-boot`, for a relay caller on a runner with limits. It has its own throttle, and it runs as this
 * Mac instead of as the caller: the leases gc takes while it shuts a device down must not count towards the caller's
 * device cap, or make an exclusive runner look in use.
 */
export function maybeAutoGc(
	ctx: CommandContext,
	self: string[] = selfCommand(),
	run: (cmd: string[], env: Record<string, string | undefined>) => void = spawnDetached,
	opts: { nice?: string[]; pidAlive?: PidAlive; noBoot?: boolean } = {}
): void {
	kickFarReleases(ctx, self, run, opts);
	if (ctx.env.WARDEN_AUTO_GC === "0" || !backgroundAllowed(ctx.env)) return;
	const store = ctx.store();
	const now = ctx.now();
	const noBoot = opts.noBoot === true;
	const throttle = noBoot ? AUTO_GC_NO_BOOT_META_KEY : AUTO_GC_META_KEY;
	const due = store.transaction(() => {
		const last = Number(store.getMeta(throttle) ?? 0);
		if (now - last < AUTO_GC_INTERVAL_MS) return false;
		store.setMeta(throttle, String(now));
		return true;
	});
	if (!due) return;
	const work = store.gcWork(now, DEFAULT_IDLE_MS, opts.pidAlive ?? processAlive);
	if (
		work.staleLeases === 0 &&
		work.idleDevices === 0 &&
		!cacheOverCap(ctx) &&
		(noBoot || !androidSnapshotsDue(store, ctx.env, now)) &&
		!(ephemeralEnabled(ctx.env) && store.getMeta(EPHEMERAL_SWEPT_META_KEY) === undefined) &&
		!goldenPruneDue(store, ctx.env, now) &&
		(noBoot || !warmEnabled(ctx.env))
	)
		return;
	const env = { ...process.env, ...ctx.env };
	if (noBoot) delete env[HOST_OWNER_ENV];
	run([...(opts.nice ?? niceCommand()), ...self, "gc", "--quiet", ...(noBoot ? ["--no-boot"] : [])], env);
}

/** The build cache is over the cap gc would prune it to; a bad `WARDEN_MAX_CACHE_SIZE` (gc skips the prune) is not. */
function cacheOverCap(ctx: CommandContext): boolean {
	const cap = cacheCap(undefined, ctx.env).bytes;
	return cap.success && cacheTotal(ctx.store()) > cap.data;
}
