import type { Owner } from "@delacour/warden-core/types";
import type { UiDevice } from "../../agent-ui/device";
import type { RequestOwner } from "../request-owner";

/**
 * The leases this server process took for callers whose host names no session. Their owner in the store is the host's
 * pid, which every server that host starts shares, so the store cannot tell which process claimed one: this can.
 */
export type ProcessClaims = {
	/** a `ui_*` call resolved its device: remembered when the call itself took the lease */
	note(device: UiDevice, caller: RequestOwner): void;
	/** whom the lease was claimed for, or undefined when this process did not claim it */
	ownerOf(leaseId: string): Owner | undefined;
};

const TAKEN: ReadonlySet<UiDevice["action"]> = new Set<UiDevice["action"]>(["claimed", "leased", "reclaimed"]);

export function createProcessClaims(): ProcessClaims {
	const owners = new Map<string, Owner>();
	return {
		note(device, caller) {
			if (caller.kind === "unidentified" && TAKEN.has(device.action)) owners.set(device.lease.id, device.lease.owner);
		},
		ownerOf: (leaseId) => owners.get(leaseId),
	};
}
