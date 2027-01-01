import type { Database } from "bun:sqlite";
import { type FarResource, isElsewhere, type Lease, resourceKey } from "./types";

/**
 * Releases still owed to a far side: of a lease on a device elsewhere (`isElsewhere`) that is gone here. An expired one
 * is dropped under the store lock, often by a claim that must not wait for a network, so the same transaction records
 * what it held there. An explicit release records it before it asks the far side. A later pass (the CLI's
 * `far-release.ts`) sends what is still owed. One that has ended stays on record for a while: see `contestFarReleases`.
 */

/** The wait after a first failed try; it doubles with each one, up to `FAR_RELEASE_BACKOFF_MAX_MS`. */
export const FAR_RELEASE_BACKOFF_MS = 60_000;
const FAR_RELEASE_BACKOFF_MAX_MS = 60 * 60_000;
/** A release tried at least once and still owed after this long is given up: the far side's own timeout is long past. */
export const FAR_RELEASE_GIVE_UP_MS = 24 * 60 * 60_000;

/** A release being sent is left alone this long (over the 60 s a host may take); then its sender is taken for dead. */
export const FAR_RELEASE_SEND_MS = 75_000;

export const FAR_RELEASES_MIGRATION = `CREATE TABLE far_releases (
	resource_key TEXT PRIMARY KEY,
	resource TEXT NOT NULL,
	queued_at INTEGER NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_at INTEGER NOT NULL
);`;

/** `shutdown`: 0 = the caller asked to leave the device up. `sending_until`: a send is under way. `ended_at`: done with. */
export const FAR_RELEASES_STATE_MIGRATION = `ALTER TABLE far_releases ADD COLUMN shutdown INTEGER NOT NULL DEFAULT 1;
	ALTER TABLE far_releases ADD COLUMN sending_until INTEGER;
	ALTER TABLE far_releases ADD COLUMN ended_at INTEGER;`;

type FarReleaseRow = {
	resource_key: string;
	resource: string;
	queued_at: number;
	attempts: number;
	shutdown: number;
	sending_until: number | null;
	ended_at: number | null;
};

/** `shutdown`: the device goes down with it (a host's; a hosted device always stops). */
export type FarRelease = { resource: FarResource; shutdown: boolean };

export type FarReleaseBatch = {
	/** to send now; each is held back from other passes meanwhile, so two at once never send it twice */
	due: FarRelease[];
	/** tried for `FAR_RELEASE_GIVE_UP_MS` and dropped just now */
	gaveUp: FarResource[];
};

/** Due at `?1`, and no lease here names the resource: one being released right now is still recorded for a moment. */
const DUE = `ended_at IS NULL AND next_at <= ?1 AND (sending_until IS NULL OR sending_until <= ?1)
	AND resource_key NOT IN (SELECT resource_key FROM leases)`;

/**
 * Record the release `lease` owes its far side, due at once (nothing for a resource of this machine). `shutdown: false`
 * leaves a host's device up; a hosted device always stops.
 */
export function queueFarRelease(db: Database, lease: Lease, now: number, opts: { shutdown?: boolean } = {}): void {
	if (!isElsewhere(lease.resource)) return;
	const shutdown = lease.resource.kind === "remote-device" || opts.shutdown !== false;
	db.query(
		"INSERT OR REPLACE INTO far_releases (resource_key, resource, queued_at, next_at, shutdown) VALUES (?, ?, ?, ?, ?)"
	).run(resourceKey(lease.resource), JSON.stringify(lease.resource), now, now, shutdown ? 1 : 0);
}

/** Record releases their caller is about to send itself: that is the first try, so a later pass waits its backoff. */
export function oweFarReleases(db: Database, releases: readonly FarRelease[], now: number): void {
	const stmt = db.query(
		`INSERT OR REPLACE INTO far_releases (resource_key, resource, queued_at, attempts, next_at, shutdown, sending_until)
		 VALUES (?, ?, ?, 1, ?, ?, ?)`
	);
	for (const { resource, shutdown } of releases) {
		const next = now + FAR_RELEASE_BACKOFF_MS;
		const until = now + FAR_RELEASE_SEND_MS;
		stmt.run(resourceKey(resource), JSON.stringify(resource), now, next, shutdown ? 1 : 0, until);
	}
}

export function countFarReleases(db: Database, now: number): number {
	return db.query<{ n: number }, [number]>(`SELECT COUNT(*) AS n FROM far_releases WHERE ${DUE}`).get(now)?.n ?? 0;
}

/** These have ended on the far side. */
export function settleFarReleases(db: Database, resources: readonly FarResource[]): void {
	const stmt = db.query("UPDATE far_releases SET ended_at = queued_at, sending_until = NULL WHERE resource_key = ?");
	for (const r of resources) stmt.run(resourceKey(r));
}

/** These could not be sent: still owed, and no longer under way. */
export function unsentFarReleases(db: Database, resources: readonly FarResource[]): void {
	const stmt = db.query("UPDATE far_releases SET sending_until = NULL WHERE resource_key = ?");
	for (const r of resources) stmt.run(resourceKey(r));
}

/**
 * The releases due at `now`, each marked as being sent and pushed to its next try before it is handed out: a pass that
 * dies half way is retried like one that failed. One whose resource was leased here again since is dropped. Run it in a
 * transaction.
 */
export function takeFarReleases(db: Database, now: number): FarReleaseBatch {
	db.query(
		`DELETE FROM far_releases WHERE ended_at <= ?1 - ?2 OR EXISTS
		 (SELECT 1 FROM leases l WHERE l.resource_key = far_releases.resource_key AND l.acquired_at >= far_releases.queued_at)`
	).run(now, FAR_RELEASE_GIVE_UP_MS);
	const rows = db
		.query<FarReleaseRow, [number]>(`SELECT * FROM far_releases WHERE ${DUE} ORDER BY queued_at, resource_key`)
		.all(now);
	const batch: FarReleaseBatch = { due: [], gaveUp: [] };
	const send = db.query(
		"UPDATE far_releases SET attempts = attempts + 1, next_at = ?, sending_until = ? WHERE resource_key = ?"
	);
	const drop = db.query("DELETE FROM far_releases WHERE resource_key = ?");
	for (const row of rows) {
		const resource = JSON.parse(row.resource) as FarResource;
		if (row.attempts > 0 && now - row.queued_at >= FAR_RELEASE_GIVE_UP_MS) {
			drop.run(row.resource_key);
			batch.gaveUp.push(resource);
			continue;
		}
		const wait = Math.min(FAR_RELEASE_BACKOFF_MAX_MS, FAR_RELEASE_BACKOFF_MS * 2 ** row.attempts);
		send.run(now + wait, now + FAR_RELEASE_SEND_MS, row.resource_key);
		batch.due.push({ resource, shutdown: row.shutdown !== 0 });
	}
	return batch;
}

/**
 * What became of the releases of far leases a repeat claim was just handed back: `sending` = one is under way, ask
 * again when it is over; `sent` = one was sent, so the lease may be gone there although the claim's answer names it;
 * `untouched` = none ever was. Unless `sending`, nothing is owed for them any more: the claim holds them now. Run it in
 * a transaction.
 */
export function contestFarReleases(
	db: Database,
	resources: readonly FarResource[],
	now: number
): "sending" | "sent" | "untouched" {
	const find = db.query<FarReleaseRow, [string]>("SELECT * FROM far_releases WHERE resource_key = ?");
	const rows = resources.flatMap((r) => find.get(resourceKey(r)) ?? []);
	if (rows.some((r) => r.ended_at === null && r.sending_until !== null && r.sending_until > now)) return "sending";
	const drop = db.query("DELETE FROM far_releases WHERE resource_key = ?");
	for (const row of rows) drop.run(row.resource_key);
	return rows.some((r) => r.attempts > 0) ? "sent" : "untouched";
}
