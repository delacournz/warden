import { type HostRecord, type HostRelay, listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import type { Store } from "@delacour/warden-core/store";
import type { RelayHost } from "../remote/api.types";
import { cloudRecord, findRunner } from "./cloud";
import type { RunnerRef } from "./runner-network";

/**
 * A Mac that is unenrolled and enrolled again keeps its name but is a new runner with a new id, so a local record of
 * the old one can never be dialled again. These move the record to the new runner.
 */

type RelayedRecord = HostRecord & { relay: HostRelay };

const isRelayed = (host: HostRecord): host is RelayedRecord => host.relay !== undefined;

/** The runner a local record has moved to from `runner`, for a command that still holds the old id. */
export function replacementOf(store: Store, runner: RunnerRef): HostRelay | undefined {
	return listHosts(store)
		.filter(isRelayed)
		.find((h) => h.relay.replaced === runner.hostId && h.relay.apiUrl === runner.apiUrl)?.relay;
}

/**
 * Move every local record of `runner` to the runner enrolled under its name since, and return one of them. Undefined,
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
			// a record from before `runner` was kept: its local name is the runner's, unless `host add --host-id` chose another
			const found = findRunner(runners, relay.runner ?? host.name);
			if (found?.relayUrl === undefined) return [];
			const next = cloudRecord(host.name, found, relay, host.addedAt);
			if (next.relay === undefined) return [];
			return [{ ...next, relay: { ...next.relay, replaced: runner.hostId } }];
		});
	for (const host of moved) putHost(store, host);
	return moved[0];
}
