import type { Store } from "./store";

/** The `meta` key of a lease's ending mark; `Store.deleteLeases` deletes it with the lease. */
export function leaseEndingKey(id: string): string {
	return `lease-ending:${id}`;
}

/** How long a mark counts: a release that died after it must not make a lease that lives on look ended for good. */
export const LEASE_ENDING_MS = 120_000;

/**
 * Say that lease `id`'s device is about to be shut down for its release. The lease row stays until the device is down
 * (nobody may be handed it before that), so without the mark a live view whose stream dies first sees a live lease.
 */
export function markLeaseEnding(store: Store, id: string, now: number): void {
	store.setMeta(leaseEndingKey(id), String(now));
}

/** The device was not shut down after all. */
export function clearLeaseEnding(store: Store, id: string): void {
	store.deleteMeta(leaseEndingKey(id));
}

/** Whether lease `id` is being released right now ({@link markLeaseEnding}). */
export function leaseEnding(store: Store, id: string, now: number): boolean {
	const at = store.getMeta(leaseEndingKey(id));
	return at !== undefined && Math.abs(now - Number(at)) < LEASE_ENDING_MS;
}
