import { type HostRecord, type HostRelay, listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import type { Store } from "@delacour/warden-core/store";
import type { CommandContext } from "../context";
import { isDetached } from "../detached";
import { note } from "../output";
import type { RelayHost } from "../remote/api.types";
import { cloudRecord } from "./cloud";
import type { RunnerRef } from "./runner-network";

/**
 * A Mac that is unenrolled and enrolled again keeps its name but is a new runner with a new id, so a local record of
 * the old one can never be dialled again. These move the record to the new runner, and say so.
 */

/** store meta key (`+ <host>`): the host moved to a new runner and nobody has been told yet */
const MOVED_META = "host-replaced:";

type RelayedRecord = HostRecord & { relay: HostRelay };

const isRelayed = (host: HostRecord): host is RelayedRecord => host.relay !== undefined;

/** The runner a local record has moved to from `runner`, for a command that still holds the old id. */
export function replacementOf(store: Store, runner: RunnerRef): HostRelay | undefined {
	return listHosts(store)
		.filter(isRelayed)
		.find((h) => h.relay.replaced === runner.hostId && h.relay.apiUrl === runner.apiUrl)?.relay;
}

/**
 * Move every local record of `runner` to the runner enrolled under its name since, each with a note for
 * `showReplacedNote`, and return one of them. Undefined,
 * with nothing written, unless `listed` shows that `runner` is gone, and is the list of the very organization the
 * record names: a name is unique only there, and a same-named runner elsewhere is another Mac.
 */
export function adoptReplacement(
	store: Store,
	runner: RunnerRef,
	listed: { organization: string | undefined; runners: readonly RelayHost[] }
): RelayedRecord | undefined {
	const { organization, runners } = listed;
	if (organization === undefined || runners.some((r) => r.id === runner.hostId)) return undefined;
	const moved = listHosts(store)
		.filter(isRelayed)
		.flatMap((host): RelayedRecord[] => {
			const { relay } = host;
			if (relay.hostId !== runner.hostId || relay.apiUrl !== runner.apiUrl) return [];
			if (relay.organization !== organization) return [];
			// a record from before `runner` was kept may have any local name: `stale-record.ts` tells the member instead
			if (relay.runner === undefined) return [];
			const [found, another] = runners.filter((r) => r.name === relay.runner);
			if (found?.relayUrl === undefined || another !== undefined) return [];
			const next = cloudRecord(host.name, found, relay, host.addedAt);
			if (next.relay === undefined) return [];
			return [{ ...next, relay: { ...next.relay, replaced: runner.hostId } }];
		});
	store.transaction(() => {
		for (const host of moved) {
			putHost(store, host);
			store.setMeta(`${MOVED_META}${host.name}`, "1");
		}
	});
	return moved[0];
}

/** Forget an unsaid move of `host` (it was removed here). */
export function dropReplacedNote(store: Store, host: string): void {
	store.deleteMeta(`${MOVED_META}${host}`);
}

/**
 * Say, once, that `host` moved to a new runner. The dial that moves it cannot: most callers capture its stderr and drop
 * it on success. A detached command (the keepalive) leaves it for the next one a person or agent runs.
 */
export function showReplacedNote(ctx: CommandContext, host: string): void {
	if (isDetached(ctx.env)) return;
	const store = ctx.store();
	if (store.getMeta(`${MOVED_META}${host}`) === undefined) return;
	const mine = store.transaction(() => {
		if (store.getMeta(`${MOVED_META}${host}`) === undefined) return false;
		dropReplacedNote(store, host);
		return true;
	});
	if (mine) note(ctx, `${host} was enrolled again: using the new runner`);
}
