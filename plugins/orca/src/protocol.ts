import type { Result } from "@delacour/warden-types/result";

/** What the panel and the worker say to each other. Both sides import this file; nothing else crosses. */

export type Platform = "ios" | "android";

/** When a lease ends on its own. `held`: until a process exits, so there is no countdown. */
export type Expiry =
	| { kind: "at"; at: number }
	/** `terminal`: `warden claim` was typed in a shell, which holds it until it closes. */
	| { kind: "held"; by: "command" | "terminal" };

/**
 * How a lease was tied to the workspace: its agent's session id, or the folder it was claimed in. When neither holds
 * any more: `started` from this panel, or still `opened` in this workspace's tab.
 */
export type MatchedBy = "session" | "cwd" | "started" | "opened";

/** The live view runs in the lease owner's name, so the owner must be this workspace's now, not only once. */
export const hasLiveView = (matchedBy: MatchedBy): boolean => matchedBy === "session" || matchedBy === "cwd";

/** Whether taps in Orca's tab reach the device. `device-hub`: Xcode's Device Hub holds the simulator's input. */
export type TabInput = "ready" | "device-hub";

export type DeviceTab =
	| { kind: "closed" }
	| { kind: "open"; input: TabInput }
	/** Leased, but its simulator or emulator is not running. `open`: it still sits in the tab. */
	| { kind: "down"; open: boolean }
	/** Orca's emulator tab cannot show this device. */
	| { kind: "unsupported"; reason: "other-machine" | "physical-iphone" };

export type DeviceCard = {
	leaseId: string;
	name: string;
	platform: Platform;
	label?: string;
	/** The other machine the device runs on. */
	host?: string;
	matchedBy: MatchedBy;
	expiry: Expiry;
	tab: DeviceTab;
	/** Started from this panel, so this panel may stop it. */
	startedHere: boolean;
};

/** A `warden claim` this panel runs. One per platform and workspace. */
export type StartStatus =
	/** `queue`: it waits for room on this Mac. */
	| { kind: "starting"; since: number; queue?: { position?: number } }
	| { kind: "cancelling" }
	| { kind: "failed"; message: string };
export type DeviceStart = { platform: Platform; status: StartStatus };

/** A device Orca shows in this workspace's tab though the workspace does not lease it. */
export type ForeignDevice = {
	deviceId: string;
	name: string;
	/** `workspace`: the name of the one that leases it, when that is known. */
	lease: { kind: "none" } | { kind: "leased"; workspace?: string };
};

/** `unknown`: warden stopped answering, so the lease could not be confirmed. */
export type EndReason = "released" | "expired" | "reassigned" | "unknown";

/** A device that was open in the tab when its lease ended. */
export type EndedDevice = {
	leaseId: string;
	name: string;
	platform: Platform;
	reason: EndReason;
	endedAt: number;
	/** `pending`: Orca has not confirmed the detach yet; the worker keeps trying. */
	detach: "done" | "pending";
};

export type SnapshotProblem =
	| { code: "no-workspace" }
	| { code: "remote-workspace"; host: string }
	| { code: "no-warden" }
	| { code: "warden-failed"; message: string };

export type Snapshot =
	| {
			kind: "ready";
			workspaceId: string;
			workspaceName: string;
			devices: DeviceCard[];
			ended: EndedDevice[];
			/** What this machine can start. */
			startable: Platform[];
			starts: DeviceStart[];
			foreign: ForeignDevice[];
	  }
	| { kind: "problem"; problem: SnapshotProblem };

export type DeviceError = {
	code:
		| "not-leased-here"
		| "unsupported"
		| "no-orca"
		| "orca-failed"
		| "unavailable"
		| "not-running"
		| "not-started-here"
		| "warden-failed";
	message: string;
};

export type SnapshotInput = { workspaceId?: string };
export type DeviceInput = { workspaceId: string; leaseId: string };
/** `unlessHeld`: leave the tab alone when it could only show the device, not pass taps on. */
export type OpenInput = DeviceInput & { unlessHeld?: boolean };
/** `attached: false`: left alone, as asked. */
export type OpenResult = Result<{ input: TabInput; attached?: false }, DeviceError>;
export type CloseResult = Result<null, DeviceError>;
export type StartInput = { workspaceId: string; platform: Platform };
/** Of a start, a cancel and a dismiss: each returns at once, and the snapshot tells how it goes. */
export type StartResult = Result<null, DeviceError>;

export const REQUESTS = {
	snapshot: "leases.snapshot",
	/** Opens a device, or shows the tab of one that is open. */
	open: "device.open",
	close: "device.close",
	stop: "device.stop",
	start: "start.begin",
	cancel: "start.cancel",
	dismiss: "start.dismiss",
} as const;

/** Posted to every open panel when a device was detached or its tab changed, so it asks again at once. */
export const CHANGED_EVENT = "devices.changed";
