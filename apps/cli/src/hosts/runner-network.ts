import { type HostRelay, listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import type { Store } from "@delacour/warden-core/store";

/** One runner, however many local names it has. */
export type RunnerRef = Pick<HostRelay, "apiUrl" | "hostId">;

function records(store: Store, runner: RunnerRef) {
	return listHosts(store).flatMap((host) => {
		const { relay } = host;
		const same = relay?.hostId === runner.hostId && relay.apiUrl === runner.apiUrl;
		return same ? [{ host, relay }] : [];
	});
}

/** How the runner was last reached, or undefined when no local host is that runner. */
export function knownNetwork(store: Store, runner: RunnerRef): "any" | "tailnet" | undefined {
	const [first] = records(store, runner);
	return first && (first.relay.network ?? "any");
}

/** Keep on every record of the runner whether it takes laptops over Tailscale only (undefined = through the relay). */
export function learnNetwork(store: Store, runner: RunnerRef, network: HostRelay["network"]): void {
	for (const { host, relay } of records(store, runner)) {
		if (relay.network === network) continue;
		const { network: _, ...rest } = relay;
		putHost(store, { ...host, relay: { ...rest, ...(network !== undefined ? { network } : {}) } });
	}
}
