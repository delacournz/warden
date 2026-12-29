import type { Result } from "@delacour/warden-types/result";

/** What the panel and the worker say to each other. Both sides import this file; nothing else crosses. */

export type Platform = "ios" | "android";

/** When a lease ends on its own. `held`: a running command keeps it, so there is no countdown. */
export type Expiry = { kind: "at"; at: number } | { kind: "held" };

/**
 * How a lease was tied to the workspace: its agent's session id, or the folder it was claimed in. `opened`: Orca no
 * longer reports its agent, but the device is still in this workspace's tab.
 */
export type MatchedBy = "session" | "cwd" | "opened";

/** Whether taps in Orca's tab reach the device. `device-hub`: Xcode's Device Hub holds the simulator's input. */
export type TabInput = "ready" | "device-hub";

export type DeviceTab =
	| { kind: "closed" }
	| { kind: "open"; input: TabInput }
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
	| { kind: "ready"; workspaceId: string; workspaceName: string; devices: DeviceCard[]; ended: EndedDevice[] }
	| { kind: "problem"; problem: SnapshotProblem };

export type DeviceError = {
	code: "not-leased-here" | "unsupported" | "no-orca" | "orca-failed" | "unavailable";
	message: string;
};

export type SnapshotInput = { workspaceId?: string };
export type DeviceInput = { workspaceId: string; leaseId: string };
/** `unlessHeld`: leave the tab alone when it could only show the device, not pass taps on. */
export type OpenInput = DeviceInput & { unlessHeld?: boolean };
/** `attached: false`: left alone, as asked. */
export type OpenResult = Result<{ input: TabInput; attached?: false }, DeviceError>;
export type CloseResult = Result<null, DeviceError>;

export const REQUESTS = { snapshot: "leases.snapshot", open: "device.open", close: "device.close" } as const;

/** Posted to every open panel when a device was detached or its tab changed, so it asks again at once. */
export const CHANGED_EVENT = "devices.changed";
