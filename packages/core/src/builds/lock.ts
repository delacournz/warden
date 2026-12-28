import { type AsyncResult, err } from "@delacour/warden-types/result";
import { isLeaseAlive, type PidAlive } from "../liveness";
import { describeOwnerFor, ownerViewFor } from "../owner-view";
import type { Store } from "../store";
import type { BuildResource, Lease, Owner, Platform } from "../types";
import { BUILD_LOCK_POLL_MS, BUILD_LOCK_TTL_MS, BUILD_LOCK_WAIT_MS } from "./builds.defaults";

/** Lease key serialising work on one (project, platform, fingerprint). */
export function buildLockKey(projectKey: string, platform: Platform, hash: string): string {
	return `${projectKey}|${platform}|${hash}`;
}

/**
 * Lease key serialising local builds in one checkout: a build writes the working tree (prebuild, Pods, build/), so two
 * builds of any fingerprints in one `root` clobber each other, and a fingerprint read while one runs is of a half-written
 * native dir. `root` should be a realpath, so two spellings of one checkout share it.
 */
export function buildTreeLockKey(root: string, platform: Platform): string {
	return `tree:${root}|${platform}`;
}

export function buildResource(key: string): BuildResource {
	return { kind: "build", key };
}

export type BuildLockDeps = {
	store: Store;
	owner: Owner;
	/** pid recorded on the lock — the lock lives while this process does */
	pid: number;
	now: () => number;
	pidAlive: PidAlive;
	sleep: (ms: number) => Promise<void>;
	log?: (line: string) => void;
	/** the one line logged when this starts waiting, given the holder (default: "another warden (…) is fetching/building this app — waiting") */
	waitLine?: (holder: string) => string;
	/** called with the holder's lease on every poll while another owner holds the lock (progress, log tailing) */
	onWait?: (held: Lease) => void;
	pollMs?: number;
	waitMs?: number;
	ttlMs?: number;
};

type Attempt = { kind: "acquired"; lease: Lease } | { kind: "held"; lease: Lease };

function isUniqueViolation(error: unknown): boolean {
	return error instanceof Error && /UNIQUE constraint/i.test(error.message);
}

function attempt(deps: BuildLockDeps, resource: BuildResource): Attempt | undefined {
	try {
		return deps.store.transaction((): Attempt => {
			const now = deps.now();
			deps.store.reclaimStale(now, deps.pidAlive);
			const held = deps.store.findLeaseByResource(resource);
			if (held) return { kind: "held", lease: held };
			const lease = deps.store.insertLease(
				{ resource, owner: deps.owner, ttlMs: deps.ttlMs ?? BUILD_LOCK_TTL_MS, pid: deps.pid, label: "build" },
				now
			);
			return { kind: "acquired", lease };
		});
	} catch (error) {
		if (isUniqueViolation(error)) return undefined;
		throw error;
	}
}

/** One poll while another owner holds the lock: the wait line the first time, `onWait` every time. */
function noticeHolder(deps: BuildLockDeps, held: Lease, first: boolean): void {
	if (first) {
		const holder = describeOwnerFor(held.owner, ownerViewFor(deps.owner, deps.store));
		deps.log?.(deps.waitLine?.(holder) ?? `another warden (${holder}) is fetching/building this app — waiting`);
	}
	deps.onWait?.(held);
}

/**
 * Run `fn` holding the build lease for `key`. While another live owner holds it, poll (up to
 * `waitMs`); callers re-check the cache inside `fn`, so a waiter ends up with the holder's result
 * instead of downloading/building again. The lease is always released.
 */
export async function withBuildLock<T>(deps: BuildLockDeps, key: string, fn: () => AsyncResult<T>): AsyncResult<T> {
	const resource = buildResource(key);
	const started = deps.now();
	const waitMs = deps.waitMs ?? BUILD_LOCK_WAIT_MS;
	let announced = false;
	for (;;) {
		const got = attempt(deps, resource);
		if (got?.kind === "acquired") {
			try {
				return await fn();
			} finally {
				deps.store.deleteLeases([got.lease.id]);
			}
		}
		if (deps.now() - started >= waitMs) {
			return err(
				`timed out waiting for build lock ${key}${got ? ` (held by ${describeOwnerFor(got.lease.owner, ownerViewFor(deps.owner, deps.store))})` : ""}`
			);
		}
		if (got) {
			noticeHolder(deps, got.lease, !announced);
			announced = true;
		}
		await deps.sleep(deps.pollMs ?? BUILD_LOCK_POLL_MS);
	}
}

/** Keys of build leases currently alive (prune never deletes these). */
export function liveBuildLocks(store: Store, now: number, pidAlive: PidAlive): Set<string> {
	return new Set(
		store
			.listLeases()
			.filter((l) => isLeaseAlive(l, now, pidAlive))
			.flatMap((l) => (l.resource.kind === "build" ? [l.resource.key] : []))
	);
}
