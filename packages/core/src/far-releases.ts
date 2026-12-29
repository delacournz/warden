import type { Database } from "bun:sqlite";
import { type FarResource, isElsewhere, type Lease, resourceKey } from "./types";

/**
 * Releases still owed to a far side. An expired lease on a device elsewhere (`isElsewhere`) is dropped here under the
 * store lock, often by a claim that must not wait for a network; what it held there is recorded in the same
 * transaction, and a later pass (the CLI's `far-release.ts`) sends it.
 */

/** The wait after a first failed try; it doubles with each one, up to `FAR_RELEASE_BACKOFF_MAX_MS`. */
export const FAR_RELEASE_BACKOFF_MS = 60_000;
const FAR_RELEASE_BACKOFF_MAX_MS = 60 * 60_000;
/** A release tried at least once and still owed after this long is given up: the far side's own timeout is long past. */
export const FAR_RELEASE_GIVE_UP_MS = 24 * 60 * 60_000;

export const FAR_RELEASES_MIGRATION = `CREATE TABLE far_releases (
	resource_key TEXT PRIMARY KEY,
	resource TEXT NOT NULL,
	queued_at INTEGER NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_at INTEGER NOT NULL
);`;

type FarReleaseRow = { resource_key: string; resource: string; queued_at: number; attempts: number };

export type FarReleaseBatch = {
	/** to send now; each is held back from other passes until its backoff, so two at once never send it twice */
	due: FarResource[];
	/** tried for `FAR_RELEASE_GIVE_UP_MS` and dropped just now */
	gaveUp: FarResource[];
};

/** Record the release `lease` owes its far side (nothing for a resource of this machine). */
export function queueFarRelease(db: Database, lease: Lease, now: number): void {
	if (!isElsewhere(lease.resource)) return;
	db.query("INSERT OR REPLACE INTO far_releases (resource_key, resource, queued_at, next_at) VALUES (?, ?, ?, ?)").run(
		resourceKey(lease.resource),
		JSON.stringify(lease.resource),
		now,
		now
	);
}

export function countFarReleases(db: Database, now: number): number {
	return (
		db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM far_releases WHERE next_at <= ?").get(now)?.n ?? 0
	);
}

export function settleFarReleases(db: Database, resources: readonly FarResource[]): void {
	const stmt = db.query("DELETE FROM far_releases WHERE resource_key = ?");
	for (const r of resources) stmt.run(resourceKey(r));
}

/**
 * The releases due at `now`, each pushed to its next try before it is handed out: a pass that dies half way is retried
 * like one that failed. One whose resource a lease here holds again is dropped. Run it in a transaction.
 */
export function takeFarReleases(db: Database, now: number): FarReleaseBatch {
	db.query("DELETE FROM far_releases WHERE resource_key IN (SELECT resource_key FROM leases)").run();
	const rows = db
		.query<FarReleaseRow, [number]>("SELECT * FROM far_releases WHERE next_at <= ? ORDER BY queued_at, resource_key")
		.all(now);
	const batch: FarReleaseBatch = { due: [], gaveUp: [] };
	const retry = db.query("UPDATE far_releases SET attempts = attempts + 1, next_at = ? WHERE resource_key = ?");
	for (const row of rows) {
		const resource = JSON.parse(row.resource) as FarResource;
		if (row.attempts > 0 && now - row.queued_at >= FAR_RELEASE_GIVE_UP_MS) {
			batch.gaveUp.push(resource);
			continue;
		}
		const wait = Math.min(FAR_RELEASE_BACKOFF_MAX_MS, FAR_RELEASE_BACKOFF_MS * 2 ** row.attempts);
		retry.run(now + wait, row.resource_key);
		batch.due.push(resource);
	}
	settleFarReleases(db, batch.gaveUp);
	return batch;
}
