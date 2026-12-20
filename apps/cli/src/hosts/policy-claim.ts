import type { CapacityDeps } from "@delacour/warden-core/claim";
import { claimError } from "@delacour/warden-core/claim-errors";
import { processAlive } from "@delacour/warden-core/liveness";
import type { Lease, Owner } from "@delacour/warden-core/types";
import { overCeiling, policyGate, readMeasured, readPolicy, withPolicyPressure } from "./policy";

/** how often a claim at the policy's device cap looks again (the boot queue's own poll) */
export const POLICY_POLL_MS = 2_000;

export type RelayClaimGate =
	/** go on; `capacity` folds the RAM/CPU ceilings into the claim's capacity reader, `waitedMs` is spent `--wait` */
	| { kind: "ok"; capacity: (deps: CapacityDeps) => CapacityDeps; waitedMs: number }
	/** refused at once (`exclusive`), exit 2 */
	| { kind: "refused"; message: string }
	/** a coded claim error (`NO_CAPACITY[…]`) */
	| { kind: "failed"; error: string };

type GateStore = { getMeta(key: string): string | undefined; listLeases(): Lease[] };

/**
 * The runner policy in front of a relay owner's `claim` (`hosts/policy.ts`). `exclusive` refuses; at `maxDevices`
 * the claim waits, re-reading the policy and leases every {@link POLICY_POLL_MS}, for at most `waitMs`, then ends
 * `NO_CAPACITY[cpu-budget]` (the code a unit cap gives). The ceilings are applied by the returned `capacity`.
 * Two relay claims racing for the last slot can both pass; the cap is checked again on each claim, not held.
 */
export async function relayPolicyGate(input: {
	store: GateStore;
	owner: Owner;
	count: number;
	waitMs: number;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
}): Promise<RelayClaimGate> {
	const { store, owner, count, waitMs, now, sleep } = input;
	const started = now();
	for (;;) {
		const policy = readPolicy(store);
		const gate = policyGate({ policy, owner, leases: store.listLeases(), now: now(), pidAlive: processAlive, count });
		const waited = now() - started;
		if (gate.kind === "refused") return gate;
		if (gate.kind === "ok") {
			return {
				kind: "ok",
				waitedMs: waited,
				capacity: (deps) => withPolicyPressure(deps, () => overCeiling(readPolicy(store), readMeasured(store, now()))),
			};
		}
		if (waited >= waitMs) {
			return {
				kind: "failed",
				error: claimError({ code: "NO_CAPACITY", capacityReason: "cpu-budget" }, `timed out waiting: ${gate.message}`),
			};
		}
		await sleep(Math.min(POLICY_POLL_MS, waitMs - waited));
	}
}
