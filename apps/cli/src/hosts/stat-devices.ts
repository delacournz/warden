import { splitBiometricProfile } from "@delacour/warden-core/biometrics";
import { splitCameraProfile } from "@delacour/warden-core/camera-profile";
import { isLeaseAlive, type PidAlive } from "@delacour/warden-core/liveness";
import type { InventoryDevice, Lease, Owner } from "@delacour/warden-core/types";
import { isOwnGc, isRelayOwner } from "./policy";
import { isStatModel, isStatOs, isStatUser, STAT_DEVICES_MAX, type StatDevice } from "./relay-protocol";

/** Only words Apple uses in a device type: `warden-iphone-<anything>-1` is a name someone may have typed. */
const IOS_MODEL =
	/^(?:iphone|ipad)(?:-(?:\d{1,2}(?:e|s|st|nd|rd|th|gb)?|[am]\d{1,2}|pro|max|plus|mini|air|duo|se|x|xs|xr|inch|generation))*$/;
/** Android Studio's own device names, with the `-api-35` it adds to an AVD's name left off. */
const ANDROID_MODEL =
	/^(pixel(?:-(?:\d{1,2}a?|pro|xl|fold|tablet))*|(?:small|medium)-(?:phone|tablet)|resizable)(?:-api-\d+(?:-\d+)*)?$/;

/**
 * The hardware a device simulates, or null. A profile can come from a name someone chose (an AVD's, or a simulator
 * called `warden-…-1`), which may name a customer or a person, so only standard hardware names pass.
 */
export function modelOf(device: Pick<InventoryDevice, "platform" | "profile">): string | null {
	if (device.profile === undefined) return null;
	const { profile } = splitBiometricProfile(splitCameraProfile(device.profile).profile);
	const model = device.platform === "ios" ? IOS_MODEL.exec(profile)?.[0] : ANDROID_MODEL.exec(profile)?.[1];
	return model !== undefined && isStatModel(model) ? model : null;
}

/** `iOS-26-5` → `26.5`, `android-35` → `35`; null for anything else. */
export function osOf(runtime: string | undefined): string | null {
	const version = /^(?:iOS|android)-(\d+(?:-\d+)*)$/.exec(runtime ?? "")?.[1]?.replaceAll("-", ".");
	return version !== undefined && isStatOs(version) ? version : null;
}

/** Only a member has a `user`: the relay vouched for that id. An ssh laptop's is whatever its grant was called. */
function heldBy(owner: Owner, since: number): NonNullable<StatDevice["held"]> {
	if (owner.kind !== "host") return { by: owner.kind, since };
	if (!isRelayOwner(owner)) return { by: "ssh", since };
	return { by: "member", since, ...(isStatUser(owner.user) ? { user: owner.user } : {}) };
}

/**
 * The simulators and emulators running on this machine, for a `stat`: held ones first, longest held first. Phones are left
 * out, and one this machine's own `gc` is tidying counts as free. The relay refuses a whole `stat` over one bad row, and
 * takes the runner offline after a few, so a value it would refuse is null here and the list is cut to its maximum.
 */
export function statDevices(
	devices: readonly InventoryDevice[],
	leases: readonly Lease[],
	now: number,
	pidAlive: PidAlive
): StatDevice[] {
	const holders = new Map<string, NonNullable<StatDevice["held"]>>();
	for (const lease of leases) {
		if (lease.resource.kind !== "device" || isOwnGc(lease) || !isLeaseAlive(lease, now, pidAlive)) continue;
		const since = Math.max(0, Math.trunc(lease.acquiredAt));
		holders.set(`${lease.resource.platform}:${lease.resource.id}`, heldBy(lease.owner, since));
	}
	const rows: StatDevice[] = [];
	for (const device of devices) {
		if (device.physical !== undefined || device.state === "shutdown") continue;
		rows.push({
			platform: device.platform,
			model: modelOf(device),
			os: osOf(device.runtime),
			state: device.state,
			held: holders.get(`${device.platform}:${device.id}`) ?? null,
		});
	}
	const heldSince = (row: StatDevice) => row.held?.since ?? Number.MAX_SAFE_INTEGER;
	return rows.sort((a, b) => heldSince(a) - heldSince(b)).slice(0, STAT_DEVICES_MAX);
}
