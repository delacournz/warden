/**
 * Test fixture for `policy-claim.test.ts`: one relay owner's claim of one iOS device under the stored runner policy,
 * run as its own process so two of them race for the store lock. Waits until `startAt` (ms epoch) so both start
 * together, then prints `granted` or the claim error.
 */
import { claimDevices } from "@delacour/warden-core/claim";
import { processAlive } from "@delacour/warden-core/liveness";
import type { DeviceProvider } from "@delacour/warden-core/providers/provider.types";
import { openStore } from "@delacour/warden-core/store";
import type { InventoryDevice } from "@delacour/warden-core/types";
import { ok } from "@delacour/warden-types/result";
import { relayAdmission } from "./policy-claim";

const [dbPath, user, startAt] = process.argv.slice(2);
if (!dbPath || !user || !startAt) throw new Error("usage: policy-claim.race-fixture.ts <db> <user> <startAt>");

const sims: InventoryDevice[] = ["A", "B"].map((id) => ({
	platform: "ios",
	id,
	name: `warden-iphone-17-${id}`,
	state: "booted",
	wardenCreated: true,
	profile: "iphone-17",
}));
const provider: DeviceProvider = {
	platform: "ios",
	inventory: async () => ok(sims.map((d) => ({ ...d }))),
	create: async () => ok(sims[0] as InventoryDevice),
	boot: async () => ok(undefined),
	waitReady: async () => ok(undefined),
	shutdown: async () => ok(undefined),
};

const store = openStore(dbPath);
const owner = { kind: "host" as const, machineId: `mach-${user}`, user, org: "org-1" };
const relay = relayAdmission({ store, owner, pidAlive: processAlive });
await Bun.sleep(Math.max(0, Number(startAt) - Date.now()));
const result = await claimDevices({
	store,
	provider,
	owner,
	request: { platform: "ios", profile: "iphone-17", count: 1, max: 2 },
	ttlMs: 600_000,
	now: () => Date.now(),
	pidAlive: processAlive,
	waitMs: 0,
	admission: (view) => {
		// widen the window between the count and the insert: under the lock it changes nothing
		Bun.sleepSync(15);
		return relay.admission(view);
	},
});
store.close();
console.log(result.success ? "granted" : result.error);
