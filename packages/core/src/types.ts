import type { WaitReason } from "./queue";

export type Platform = "ios" | "android";

/** Facts about a real phone/tablet, from its provider. Only physical devices carry one. */
export type PhysicalInfo =
	| { platform: "android"; transport: "usb" | "wifi"; adbState: string; hwSerial?: string; model?: string }
	| {
			platform: "ios";
			transport: "wired" | "localNetwork";
			deviceType: string;
			osVersion: string;
			developerMode: boolean;
			ddi: boolean;
			tunnelIp?: string;
			/** devicectl's pairing state when it is not `paired` (the reason the device is not ready) */
			pairingState?: string;
			/** devicectl's `tunnelState` (`connected` = reachable now); a `localNetwork` phone is often `disconnected` until something talks to it */
			tunnelState?: string;
			/** why a paired phone cannot be reached right now (its `lockState` probe failed); set means never auto-picked */
			unreachable?: string;
			/** `lockState.passcodeRequired` from the reachability probe (true = locked); only set when that probe ran and answered */
			locked?: boolean;
	  };

export type DeviceResource = {
	kind: "device";
	platform: Platform;
	id: string;
	name: string;
	/** set on leases of real devices; id stays the transport id (adb serial / CoreDevice UDID) */
	physical?: { transport: string; hwSerial?: string };
};
export type PortResource = { kind: "port"; port: number };
export type BuildResource = { kind: "build"; key: string };
/**
 * A hosted device leased through warden cloud: `id` is the warden-api device id, never a local udid/serial.
 * `account` / `organizationId` = what it was claimed under, so release / heartbeat / view reach it from any directory
 * (unset on leases from before named accounts: the caller's current login is used).
 */
export type RemoteDeviceResource = {
	kind: "remote-device";
	platform: Platform;
	id: string;
	name: string;
	account?: string;
	organizationId?: string;
};
/**
 * A device on another Mac (`warden claim --host`): `id` / `name` are the host's udid / serial and device name,
 * `remoteLeaseId` the lease the host holds for this laptop (a host owner there). `expiresAt` is set
 * when the host itself ends then (a hosted Mac's session): the lease is capped there and ends `host_expired`.
 */
export type HostDeviceResource = {
	kind: "host-device";
	host: string;
	remoteLeaseId: string;
	platform: Platform;
	id: string;
	name: string;
	expiresAt?: number;
};
export type Resource = DeviceResource | PortResource | BuildResource | RemoteDeviceResource | HostDeviceResource;

/** A device that is not on this machine; `isElsewhere` tells. */
export type FarResource = RemoteDeviceResource | HostDeviceResource;

/**
 * A device that is not on this machine (another host's, or a hosted one). It keeps running when this machine restarts,
 * so its lease must too: dropping the row here would leave the far side held, or billed, until its own timeout.
 */
export function isElsewhere(resource: Resource): resource is FarResource {
	return resource.kind === "host-device" || resource.kind === "remote-device";
}

export type AgentOwner = { kind: "agent"; sessionId: string; cwd: string; repo?: string; worktree?: string };
export type UserOwner = { kind: "user"; pid: number; tty?: string; cwd: string; repo?: string; worktree?: string };
export type CiOwner = { kind: "ci"; runId: string };
/**
 * A laptop driving this Mac over `warden host` (`__host-serve`): who it is comes from the SSH key it authenticated
 * with (its `host grant`: `machineId` + `user`) or from the owner the relay vouches for (`machineId`, `user` and, from
 * a proto 2 relay, `org`), never from a flag. Leases it holds are TTL-only (no pid). Two host owners are the same only
 * when every field matches, `org` included: an owner without `org` (an ssh grant, an older relay) is never the same
 * as one with it. Every session on that laptop, for that user, counts as one owner here.
 */
export type HostOwner = { kind: "host"; machineId: string; user: string; org?: string };

/** The identity a relay vouches for on a channel (`RelayOwner` in the CLI's relay protocol), structurally. */
export type RelayIdentity = { machineId: string; user: string; org?: string };
export type Owner = AgentOwner | UserOwner | CiOwner | HostOwner;

export type Lease = {
	id: string;
	resource: Resource;
	owner: Owner;
	label?: string;
	acquiredAt: number;
	heartbeatAt: number;
	ttlMs: number;
	pid?: number;
	/** the owner booted this device (it was off when leased) — so it's theirs to shut down on release */
	bootedByOwner?: boolean;
	/**
	 * Heartbeat period of the process that holds this lease (`run` / `dev` / `batch` / `e2e`, which also
	 * record their own `pid`). With a pid, a dead pid makes the lease stale after `LOST_HEARTBEATS` periods.
	 */
	heartbeatMs?: number;
	/**
	 * The holding process (`warden dev`) lets its owner's other processes drive the device beside it: `warden ui`
	 * attaches to it instead of refusing with `device_busy`, and never releases it. Other owners still see it as foreign.
	 */
	shared?: boolean;
	/**
	 * The `claimDevices` call(s) that took this lease: a wrapper's legs share one id, so the per-owner limit counts
	 * claims, not devices. Absent on leases an older binary wrote (each counts as its own claim).
	 */
	claimId?: string;
	/**
	 * Taken in an earlier boot of this machine (set by the store as it reads the row, never stored): nothing the lease
	 * protected survived, so it is dead whatever its heartbeat and pid say. Never set on a device elsewhere
	 * (`isElsewhere`).
	 */
	endedByReboot?: true;
	/**
	 * `pid` was recorded in an earlier boot of this machine, on a lease a restart does not end (a device elsewhere): it
	 * is no proof of life, since another process may have it now. Set by the store as it reads the row, never stored.
	 */
	pidFromEarlierBoot?: true;
};

export type DeviceState = "booted" | "shutdown" | "booting";

/** A device as seen by a provider, enriched with warden's own bookkeeping. */
export type InventoryDevice = {
	platform: Platform;
	id: string;
	name: string;
	state: DeviceState;
	/** true when warden created this device (sim) or launched it (emulator) */
	wardenCreated: boolean;
	/** warden profile slug, e.g. `iphone-17` */
	profile?: string;
	/** runtime identifier or version, e.g. `iOS-26-5` */
	runtime?: string;
	/** a golden image (`warden-golden-*`): clone source only — never allocated, adopted, booted by gc or counted in a pool */
	golden?: boolean;
	/** reported bad: never allocated until `warden sim unquarantine` */
	quarantined?: boolean;
	/** a real phone/tablet: never booted, shut down, created, adopted, counted in capacity or recorded as a warden device */
	physical?: PhysicalInfo;
};

export type DeviceRequest = {
	platform: Platform;
	profile: string;
	runtime?: string;
	count: number;
	/** max warden-created devices for this platform+profile */
	max: number;
	/** allow allocating foreign (non-warden) devices that match the profile */
	adopt?: boolean;
	/** opt-in: only physical devices (optionally just these ids), never create or boot */
	physical?: {
		ids?: string[];
		/** allowlist: with no `ids`, only these devices are picked (`physical.allow` / `WARDEN_PHYSICAL_IDS`); `ids` beat it */
		allow?: string[];
	};
};

export type AllocationStep =
	| { action: "reuse"; device: InventoryDevice }
	| { action: "boot"; device: InventoryDevice }
	| { action: "create"; name: string };

export type AllocationPlan =
	| { kind: "assign"; steps: AllocationStep[]; stale: string[] }
	| { kind: "wait"; available: number; needed: number; stale: string[] };

export function resourceKey(resource: Resource): string {
	switch (resource.kind) {
		case "device":
			return `device:${resource.platform}:${resource.id}`;
		case "port":
			return `port:${resource.port}`;
		case "build":
			return `build:${resource.key}`;
		case "remote-device":
			return `remote-device:${resource.platform}:${resource.id}`;
		case "host-device":
			return `host-device:${resource.host}:${resource.remoteLeaseId}`;
	}
}

export function describeOwner(owner: Owner): string {
	switch (owner.kind) {
		case "agent":
			return `agent ${owner.sessionId}`;
		case "user":
			return `user pid ${owner.pid}`;
		case "ci":
			return `ci ${owner.runId}`;
		case "host":
			return `host ${owner.user}@${owner.machineId}`;
	}
}

/** Owner location for messages: `repo/worktree` when known. */
export function ownerLocation(owner: Owner): string | undefined {
	if (owner.kind === "ci" || owner.kind === "host") return undefined;
	const parts = [owner.repo, owner.worktree].filter((p): p is string => Boolean(p));
	return parts.length > 0 ? parts.join("/") : owner.cwd;
}

export function sameOwner(a: Owner, b: Owner): boolean {
	if (a.kind === "agent" && b.kind === "agent") return a.sessionId === b.sessionId;
	if (a.kind === "user" && b.kind === "user") return a.pid === b.pid;
	if (a.kind === "ci" && b.kind === "ci") return a.runId === b.runId;
	if (a.kind === "host" && b.kind === "host") return sameHostOwner(a, b);
	return false;
}

/** Every field equal; an absent `org` only equals another absent `org`. */
function sameHostOwner(a: HostOwner, b: HostOwner): boolean {
	return a.machineId === b.machineId && a.user === b.user && a.org === b.org;
}

/** The store's owner for an identity the relay vouched for: every field it supplied, none invented. */
export function hostOwnerFromRelay(relay: RelayIdentity): HostOwner {
	return {
		kind: "host",
		machineId: relay.machineId,
		user: relay.user,
		...(relay.org !== undefined ? { org: relay.org } : {}),
	};
}

/** Whether `owner` (a lease's, a queue row's) is the caller the relay vouched for. */
export function sameRelayOwner(owner: Owner, relay: RelayIdentity): boolean {
	return sameOwner(owner, hostOwnerFromRelay(relay));
}

/** A claim waiting for host capacity to boot devices (`boot_queue` row). */
export type QueueEntry = {
	id: string;
	platform: Platform;
	profile: string;
	/** capacity units the boots need */
	units: number;
	/** numeric base priority (see `PRIORITY` in queue.ts); aging adds to it */
	priority: number;
	enqueuedAt: number;
	heartbeatAt: number;
	owner: Owner;
	label?: string;
	pid?: number;
	/** why the claim waits, rewritten every round (absent on rows an older binary wrote) */
	reason?: WaitReason;
	/** the claim this row belongs to (absent on rows an older binary wrote) */
	claimId?: string;
};

/** The one constructor of a device lease resource: carries `physical` for real devices. */
export function deviceResourceOf(d: InventoryDevice): DeviceResource {
	const resource: DeviceResource = { kind: "device", platform: d.platform, id: d.id, name: d.name };
	if (d.physical) {
		resource.physical = {
			transport: d.physical.transport,
			...(d.physical.platform === "android" && d.physical.hwSerial !== undefined
				? { hwSerial: d.physical.hwSerial }
				: {}),
		};
	}
	return resource;
}

const PHYSICAL_IOS_ID = /^(?:[0-9A-F]{8}-[0-9A-F]{16}|[0-9a-f]{40})$/i;

/** An iPhone/iPad hardware UDID: `XXXXXXXX-XXXXXXXXXXXXXXXX` or 40 hex (older devices); a simulator UUID is neither. */
export function isPhysicalIosId(id: string): boolean {
	return PHYSICAL_IOS_ID.test(id);
}

/** A device warden may not boot, shut down, create, erase or count in host capacity. */
export function isPhysicalDevice(d: Pick<InventoryDevice, "physical">): boolean {
	return d.physical !== undefined;
}

/** Is a physical device usable now: an Android phone in adb state `device`, an iOS device its provider reports `booted` (paired and available). */
export function isPhysicalReady(d: InventoryDevice): boolean {
	if (!d.physical) return false;
	if (d.physical.platform === "android") return d.physical.adbState === "device";
	return d.state === "booted" && d.physical.unreachable === undefined;
}

/** Why a physical device cannot be used now (undefined = ready, or not a phone), as `<label>: <hint>`; `devices` and a failed claim print it. */
export function physicalNotReadyReason(d: InventoryDevice): string | undefined {
	const p = d.physical;
	if (!p || isPhysicalReady(d)) return undefined;
	if (p.platform === "android") {
		if (p.adbState === "unauthorized") return "unauthorized: accept the USB debugging prompt on the phone";
		if (p.adbState === "offline") return "offline: reconnect the cable or re-run adb connect";
		return `${p.adbState}: adb does not list it as ready`;
	}
	if (p.pairingState !== undefined) return `unpaired: ${p.pairingState}; pair and trust it in Xcode`;
	if (!p.developerMode) return "developer mode off: enable it in Settings > Privacy & Security";
	if (p.unreachable !== undefined) return `offline: ${p.unreachable}`;
	return "not available";
}
