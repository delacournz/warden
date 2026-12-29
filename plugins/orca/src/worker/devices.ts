import { type AsyncResult, ok, type Result } from "@delacour/warden-types/result";
import type {
	CloseResult,
	DeviceCard,
	DeviceError,
	DeviceInput,
	DeviceTab,
	EndedDevice,
	EndReason,
	OpenInput,
	OpenResult,
	Snapshot,
	SnapshotProblem,
	TabInput,
} from "../protocol";
import type { AgentLease } from "./leases";
import { type MatchedLease, matchLeases } from "./match";
import type { OrcaCli } from "./orca-cli";
import type { OpenDevice, SavedState } from "./saved-state";

/** `host`: the machine a workspace is on when that is not this Mac. */
export type Workspace = { id: string; name: string; path: string; host: string | undefined };
export type ListProblem = Extract<SnapshotProblem, { code: "no-warden" | "warden-failed" }>;

export type DevicesDeps = {
	now: () => number;
	workspaces: () => AsyncResult<Workspace[]>;
	sessionIds: (workspaceId: string) => Promise<string[]>;
	realpath: (path: string) => string;
	/** `fresh` skips any cache: an open or a check must see the leases as they are now. */
	listLeases: (options: { fresh: boolean }) => AsyncResult<AgentLease[], ListProblem>;
	orca: OrcaCli;
	readInput: (lease: Pick<AgentLease, "platform" | "deviceId">) => Promise<TabInput>;
	load: () => Promise<SavedState | undefined>;
	save: (state: SavedState) => Promise<void>;
	/** A device was opened, closed or detached. */
	onChange: () => void;
	log: (message: string) => void;
};

export type Devices = {
	snapshot(workspaceId: string | undefined): Promise<Snapshot>;
	open(input: OpenInput): Promise<OpenResult>;
	/** The lease as warden has it now, only if it is this workspace's. */
	leaseFor(input: DeviceInput): AsyncResult<{ lease: MatchedLease }, DeviceError>;
	close(input: DeviceInput): Promise<CloseResult>;
	/** Detaches every open device whose lease is over. Run it often while `watching()`. */
	check(): Promise<void>;
	watching(): boolean;
	/** Detaches everything at once, for a worker that is about to stop. Saves nothing: storage is gone by then. */
	letGo(): Promise<void>;
};

/** Failed reads of the lease list before an open device counts as no longer leased. */
const MAX_FAILURES = 3;
const ENDED_SHOWN_MS = 10 * 60_000;
/** How often a check also asks whether the person closed the tab, and whether taps still reach the device. */
const TAB_CHECK_MS = 3_000;

const fail = (code: DeviceError["code"], message: string): { success: false; error: DeviceError } => ({
	success: false,
	error: { code, message },
});
const NOT_LEASED = fail("not-leased-here", "This workspace no longer leases that device.");

function unsupportedReason(lease: AgentLease): Extract<DeviceTab, { kind: "unsupported" }>["reason"] | undefined {
	if (lease.host !== undefined) return "other-machine";
	return lease.physical && lease.platform === "ios" ? "physical-iphone" : undefined;
}

/**
 * Ties warden's leases to Orca's emulator tab. Orca shows one device per workspace and knows nothing about leases,
 * so this remembers what it attached and detaches it once the lease is over. It never extends a lease and never
 * shuts a device down.
 */
export function createDevices(deps: DevicesDeps): Devices {
	let state: SavedState = { open: [], ended: [] };
	let loaded: Promise<void> | undefined;
	let failures = 0;
	let tabsCheckedAt = 0;
	/** Lease ids whose device is not in the tab: closed in Orca, or its attach went unanswered. Still watched: it can appear by itself. */
	const closedInOrca = new Set<string>();

	/** Changes run one at a time, so a check cannot detach what an open is attaching. */
	let queue: Promise<unknown> = Promise.resolve();
	function exclusive<T>(run: () => Promise<T>): Promise<T> {
		const next = queue.then(async () => {
			await ready();
			return run();
		});
		queue = next.catch(() => undefined);
		return next;
	}

	function ready(): Promise<void> {
		loaded ??= deps.load().then((saved) => {
			state = saved ?? state;
		});
		return loaded;
	}

	async function update(next: SavedState): Promise<void> {
		state = next;
		await deps.save(next);
		deps.onChange();
	}

	async function resolve(workspaceId: string | undefined): AsyncResult<{ workspace: Workspace; all: Workspace[] }> {
		const listed = await deps.workspaces();
		if (!listed.success) return listed;
		const workspace = listed.data.find((candidate) => candidate.id === workspaceId);
		return workspace ? ok({ workspace, all: listed.data }) : { success: false, error: "no such workspace" };
	}

	async function match(
		leases: readonly AgentLease[],
		{ workspace, all }: { workspace: Workspace; all: Workspace[] }
	): Promise<MatchedLease[]> {
		const allPaths = all.filter((candidate) => candidate.host === undefined).map((candidate) => candidate.path);
		const sessionIds = await deps.sessionIds(workspace.id);
		return matchLeases(leases, { path: workspace.path, allPaths, sessionIds }, deps.realpath);
	}

	/** Leases still in the workspace's tab though nothing ties them to it any more: only the panel can detach them. */
	function leftInTab(leases: readonly AgentLease[], matched: readonly MatchedLease[], workspaceId: string) {
		return leases.flatMap((lease): MatchedLease[] => {
			if (matched.some((other) => other.leaseId === lease.leaseId)) return [];
			return tabOf(lease, workspaceId).kind === "open" ? [{ ...lease, matchedBy: "opened" }] : [];
		});
	}

	function tabOf(lease: AgentLease, workspaceId: string): DeviceTab {
		const reason = unsupportedReason(lease);
		if (reason) return { kind: "unsupported", reason };
		const open = state.open.find((device) => device.leaseId === lease.leaseId && device.workspaceId === workspaceId);
		if (!open || open.ending || closedInOrca.has(lease.leaseId)) return { kind: "closed" };
		return { kind: "open", input: open.input };
	}

	function endedIn(workspaceId: string): EndedDevice[] {
		const pending = state.open.flatMap(({ leaseId, name, platform, ending, workspaceId: id }): EndedDevice[] =>
			ending && id === workspaceId
				? [{ leaseId, name, platform, reason: ending.reason, endedAt: ending.at, detach: "pending" }]
				: []
		);
		const done = state.ended
			.filter((device) => device.workspaceId === workspaceId && deps.now() - device.endedAt <= ENDED_SHOWN_MS)
			.map(
				({ leaseId, name, platform, reason, endedAt }): EndedDevice => ({
					leaseId,
					name,
					platform,
					reason,
					endedAt,
					detach: "done",
				})
			);
		return [...pending, ...done];
	}

	/** Why an open device's lease is over, or undefined while it lives. */
	function endOf(device: OpenDevice, leases: readonly AgentLease[]): EndReason | undefined {
		if (leases.some((lease) => lease.leaseId === device.leaseId)) return undefined;
		if (leases.some((lease) => lease.host === undefined && lease.deviceId === device.deviceId)) return "reassigned";
		return device.expiry.kind === "at" && device.expiry.at <= deps.now() ? "expired" : "released";
	}

	/** True once the device is no longer attached to the workspace it was opened in. */
	async function detach(device: OpenDevice): Promise<boolean> {
		const attached = await deps.orca.attachedDevices(device.workspacePath);
		if (attached.success && !attached.data.includes(device.deviceId)) return true;
		const detached = await deps.orca.detach(device);
		if (!detached.success) deps.log(`could not detach ${device.name}: ${detached.error.message}`);
		return detached.success;
	}

	async function end(device: OpenDevice, reason: EndReason): Promise<void> {
		const ending = device.ending ?? { reason, at: deps.now() };
		const rest = state.open.filter((other) => other !== device);
		if (!(await detach(device))) {
			await update({ ...state, open: [...rest, { ...device, ending }] });
			return;
		}
		const { leaseId, deviceId, platform, name, workspaceId } = device;
		const record = { leaseId, deviceId, platform, name, workspaceId, reason: ending.reason, endedAt: ending.at };
		const kept = state.ended.filter((old) => old.leaseId !== leaseId && deps.now() - old.endedAt <= ENDED_SHOWN_MS);
		closedInOrca.delete(leaseId);
		await update({ open: rest, ended: [record, ...kept] });
	}

	async function endFinished(leases: readonly AgentLease[]): Promise<void> {
		for (const device of [...state.open]) {
			const reason = device.ending?.reason ?? endOf(device, leases);
			if (reason) await end(device, reason);
		}
		const open = state.open.map((device) => {
			const lease = leases.find((candidate) => candidate.leaseId === device.leaseId);
			return lease ? { ...device, expiry: lease.expiry } : device;
		});
		state = { ...state, open };
	}

	async function refreshTabs(): Promise<void> {
		if (deps.now() - tabsCheckedAt < TAB_CHECK_MS) return;
		tabsCheckedAt = deps.now();
		for (const device of [...state.open]) {
			const { leaseId, deviceId, workspacePath } = device;
			const [attached, input] = await Promise.all([deps.orca.attachedDevices(workspacePath), deps.readInput(device)]);
			if (input !== device.input) {
				await update({ ...state, open: state.open.map((other) => (other === device ? { ...device, input } : other)) });
			}
			if (!attached.success || attached.data.includes(deviceId) === !closedInOrca.has(leaseId)) continue;
			if (attached.data.includes(deviceId)) closedInOrca.delete(leaseId);
			else closedInOrca.add(leaseId);
			deps.onChange();
		}
	}

	async function check(): Promise<void> {
		if (state.open.length === 0) return;
		const listed = await deps.listLeases({ fresh: true });
		if (listed.success) {
			failures = 0;
			await endFinished(listed.data);
			await refreshTabs();
			return;
		}
		failures += 1;
		deps.log(`could not read the leases (${failures}): ${listed.error.code}`);
		if (failures < MAX_FAILURES) return;
		for (const device of [...state.open]) await end(device, "unknown");
	}

	/** The lease, only if it is live and belongs to the workspace. Also ends what is over, which an open must not race. */
	async function leaseFor({
		leaseId,
		workspaceId,
	}: DeviceInput): Promise<Result<{ lease: MatchedLease; workspace: Workspace }, DeviceError>> {
		const scope = await resolve(workspaceId);
		if (!scope.success || scope.data.workspace.host !== undefined) return NOT_LEASED;
		const listed = await deps.listLeases({ fresh: true });
		if (!listed.success) return fail("unavailable", "warden did not answer, so the lease could not be checked.");
		await endFinished(listed.data);
		const lease = (await match(listed.data, scope.data)).find((candidate) => candidate.leaseId === leaseId);
		return lease ? ok({ lease, workspace: scope.data.workspace }) : NOT_LEASED;
	}

	/** Only a refusal means the device will not show up: a slow attach goes on in Orca, and must end with its lease. */
	async function attachFailed(device: OpenDevice, before: OpenDevice[], unanswered: boolean): Promise<void> {
		const { leaseId, deviceId, workspacePath } = device;
		const rest = before.filter((other) => other.leaseId !== leaseId);
		const now = await deps.orca.attachedDevices(workspacePath);
		const inTab = now.success ? now.data.includes(deviceId) : undefined;
		if (inTab === false && !unanswered) return update({ ...state, open: rest });
		// Not known to be in the tab, unless it already was before this attach.
		if (!inTab && rest.length === before.length) closedInOrca.add(leaseId);
		await update({ ...state, open: [...rest, device] });
	}

	async function open(input: OpenInput): Promise<OpenResult> {
		const found = await leaseFor(input);
		if (!found.success) return found;
		const { lease, workspace } = found.data;
		if (unsupportedReason(lease)) return fail("unsupported", "Orca's emulator tab cannot show this device.");
		if (input.unlessHeld && (await deps.readInput(lease)) === "device-hub") {
			return ok({ input: "device-hub", attached: false });
		}
		if (state.open.some((device) => device.deviceId === lease.deviceId && device.ending)) {
			return fail("unavailable", "Orca is still detaching this device from its last lease. Try again in a moment.");
		}

		const before = state.open;
		const { leaseId, deviceId, platform, name, expiry } = lease;
		// A device that is not in the tab is not replaced by this one, so it stays watched.
		const others = before.filter(
			(device) =>
				device.leaseId !== leaseId && (device.workspaceId !== workspace.id || closedInOrca.has(device.leaseId))
		);
		const target = { deviceId, workspacePath: workspace.path };
		const opened = { leaseId, platform, name, expiry, workspaceId: workspace.id, ...target, input: "ready" as const };
		// Saved first: if the worker dies while Orca attaches, the next one still knows to detach.
		await update({ ...state, open: [...others, opened] });
		const attached = await deps.orca.attach(target);
		if (!attached.success) {
			await attachFailed(opened, before, attached.unanswered);
			return { success: false, error: attached.error };
		}

		closedInOrca.delete(leaseId);
		const tabInput = await deps.readInput(lease);
		const ended = state.ended.filter((old) => old.workspaceId !== workspace.id || old.deviceId !== deviceId);
		await update({ open: [...others, { ...opened, input: tabInput }], ended });
		return ok({ input: tabInput });
	}

	async function close({ leaseId, workspaceId }: DeviceInput): Promise<CloseResult> {
		const device = state.open.find((other) => other.leaseId === leaseId && other.workspaceId === workspaceId);
		if (!device) return NOT_LEASED;
		if (!(await detach(device))) return fail("orca-failed", "Orca could not detach the device.");
		await update({ ...state, open: state.open.filter((other) => other !== device) });
		return ok(null);
	}

	async function snapshot(workspaceId: string | undefined): Promise<Snapshot> {
		await ready();
		const scope = await resolve(workspaceId);
		if (!scope.success) return { kind: "problem", problem: { code: "no-workspace" } };
		const { workspace } = scope.data;
		if (workspace.host !== undefined) {
			return { kind: "problem", problem: { code: "remote-workspace", host: workspace.host } };
		}
		const listed = await deps.listLeases({ fresh: false });
		if (!listed.success) return { kind: "problem", problem: listed.error };
		const matched = await match(listed.data, scope.data);
		const devices = [...matched, ...leftInTab(listed.data, matched, workspace.id)].map(
			(lease): DeviceCard => ({
				leaseId: lease.leaseId,
				name: lease.name,
				platform: lease.platform,
				...(lease.label ? { label: lease.label } : {}),
				...(lease.host ? { host: lease.host } : {}),
				matchedBy: lease.matchedBy,
				expiry: lease.expiry,
				tab: tabOf(lease, workspace.id),
			})
		);
		return {
			kind: "ready",
			workspaceId: workspace.id,
			workspaceName: workspace.name,
			devices,
			ended: endedIn(workspace.id),
		};
	}

	return {
		snapshot,
		open: (input) => exclusive(() => open(input)),
		leaseFor: (input) => exclusive(() => leaseFor(input)),
		close: (input) => exclusive(() => close(input)),
		check: () => exclusive(check),
		watching: () => state.open.length > 0,
		letGo: async () => {
			await Promise.all(state.open.map(detach));
		},
	};
}
