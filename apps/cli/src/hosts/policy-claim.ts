import type { AdmissionVerdict, AdmissionView } from "@delacour/warden-core/claim";
import type { PidAlive } from "@delacour/warden-core/liveness";
import type { Owner } from "@delacour/warden-core/types";
import { hasLimits, policyAdmission, readMeasured, readPolicy } from "./policy";
import { updateHeld } from "./update-record";

type MetaReader = { getMeta(key: string): string | undefined };

export type RelayAdmission = {
	/** `ClaimInput.admission`: asked under the store lock, in the transaction that inserts the leases */
	admission: (view: AdmissionView) => AdmissionVerdict | undefined;
	/** the message of the refusal that ended the claim (`exclusive`), so the command can exit 2; undefined = none */
	refused: () => string | undefined;
	/** true while the stored policy sets any limit: the claim then starts no background `gc` (it can boot devices) */
	limited: () => boolean;
};

/**
 * The runner policy (`hosts/policy.ts`) as a relay owner's claim admission. Policy and measured average are read
 * from the store's meta rows on every ask, inside the claim's transaction, so a policy the uplink stores mid-wait
 * applies at the next round and the device cap's count and the lease insert are one atomic step.
 */
export function relayAdmission(input: { store: MetaReader; owner: Owner; pidAlive: PidAlive }): RelayAdmission {
	const { store, owner, pidAlive } = input;
	let refusal: string | undefined;
	return {
		admission: (view) => {
			const verdict = policyAdmission({
				policy: readPolicy(store),
				measured: readMeasured(store, view.now),
				owner,
				view,
				pidAlive,
				updating: updateHeld(store, view.now),
			});
			if (verdict?.kind === "refuse") refusal = verdict.message;
			return verdict;
		},
		refused: () => refusal,
		limited: () => hasLimits(readPolicy(store)),
	};
}
