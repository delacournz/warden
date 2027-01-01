import { type AsyncResult, ok, type Result } from "@delacour/warden-types/result";
import type { LiveOffer } from "../live-protocol";
import {
	type CloseResult,
	type DeviceCard,
	type DeviceError,
	type DeviceInput,
	type DeviceTab,
	type EndedDevice,
	type EndReason,
	type ForeignDevice,
	hasLiveView,
	type OpenInput,
	type OpenResult,
	type Platform,
	type Snapshot,
	type SnapshotProblem,
	type StartInput,
	type StartResult,
	type TabInput,
} from "../protocol";
import type { ClaimedDevice, ClaimRun } from "./claim-runner";
import type { AgentLease } from "./leases";
import type { LiveViewing } from "./live/views";
import { type MatchedLease, matchLeases } from "./match";
import type { OrcaCli } from "./orca-cli";
import { isPlaceholder, type LocalDevice, type RunningDevices } from "./running";
import { EMPTY_STATE, type OpenDevice, type SavedState, type StartedDevice } from "./saved-state";
import { createStarts, type StartRequest } from "./starts";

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
	/** Undefined when the device gave no answer. */
	readInput: (device: LocalDevice) => Promise<TabInput | undefined>;
	running: (devices: readonly LocalDevice[]) => Promise<RunningDevices>;
	/** The live views that are not over. */
	viewing: () => readonly LiveViewing[];
	/** Whether the installed warden has live views at all. */
	hasLiveViews: () => Promise<boolean>;
	/** Offers a started device to a page on screen; `claim` has the last word. False when none took it. */
	offerLive: (offer: LiveOffer, claim: () => boolean) => Promise<boolean>;
	/** What this machine can start. */
	startable: Platform[];
	/** The workspace the person is in. */
	focusedWorkspace: () => Promise<string | undefined>;
	newLabel: () => string;
	claim: (request: StartRequest, sessionId: string | undefined) => AsyncResult<ClaimRun>;
	queuePlace: (label: string) => Promise<{ position?: number } | undefined>;
	pidAlive: (pid: number) => boolean;
	heartbeat: (leaseId: string) => AsyncResult<null>;
	/** Releases the lease and shuts its device down. */
	release: (leaseId: string) => AsyncResult<{ notes: string[] }>;
	load: () => Promise<SavedState | undefined>;
	save: (state: SavedState) => Promise<void>;
	/** Something the panel shows has changed. */
	onChange: () => void;
	log: (message: string) => void;
};

export type Devices = {
	snapshot(workspaceId: string | undefined): Promise<Snapshot>;
	/** For a click: opens the device, or shows it again, with its tab in front. */
	open(input: OpenInput): Promise<OpenResult>;
	/** A live view of the device came up. */
	viewed(input: DeviceInput): Promise<void>;
	/** The lease as warden has it now, only if it is this workspace's. */
	leaseFor(input: DeviceInput): AsyncResult<{ lease: MatchedLease }, DeviceError>;
	close(input: DeviceInput): Promise<CloseResult>;
	start(input: StartInput): Promise<StartResult>;
	cancelStart(input: StartInput): Promise<StartResult>;
	dismissStart(input: StartInput): Promise<StartResult>;
	/** Gives a device that was started here back and shuts it down. */
	stop(input: DeviceInput): Promise<CloseResult>;
	/** Detaches every open device whose lease is over, and extends the ones started here. Run it often while `watching()`. */
	check(): Promise<void>;
	watching(): boolean;
	/** Detaches everything and drops every start, for a worker that is about to stop. Saves nothing: storage is gone by then. */
	letGo(): Promise<void>;
};

/** Failed reads of the lease list before an open device counts as no longer leased. */
const MAX_FAILURES = 3;
const ENDED_SHOWN_MS = 10 * 60_000;
/** How often a check also asks whether the person closed the tab, and whether taps still reach the device. */
const TAB_CHECK_MS = 3_000;
/** Well within the 30 minutes a started device's lease lasts, so a few missed ones do not end it. */
const HEARTBEAT_MS = 5 * 60_000;

const fail = (code: DeviceError["code"], message: string): { success: false; error: DeviceError } => ({
	success: false,
	error: { code, message },
});
const NOT_LEASED = fail("not-leased-here", "This workspace no longer leases that device.");
const NOT_STARTED = fail("not-started-here", "Only a device started from this panel can be stopped here.");
const UDID = /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function unsupportedReason(lease: AgentLease): Extract<DeviceTab, { kind: "unsupported" }>["reason"] | undefined {
	if (lease.host !== undefined) return "other-machine";
	return lease.physical && lease.platform === "ios" ? "physical-iphone" : undefined;
}

/**
 * Ties warden's leases to Orca's emulator tab. Orca shows one device per workspace and knows nothing about leases,
 * so this remembers what it attached and detaches it once the lease is over. It extends, releases and shuts down
 * only what was started from the panel, which it also remembers.
 */
export function createDevices(deps: DevicesDeps): Devices {
	let state: SavedState = EMPTY_STATE;
	let loaded: Promise<void> | undefined;
	let failures = 0;
	let tabsCheckedAt = 0;
	/** Lease ids whose device is not in the tab: closed in Orca, or its attach went unanswered. Still watched: it can appear by itself. */
	const closedInOrca = new Set<string>();
	/** When the person last opened a device, in the tab or live, or a start did, per workspace. */
	const openedAt = new Map<string, number>();
	const beatAt = new Map<string, number>();
	/** What Orca's tab showed a moment ago, per workspace. */
	const tabs = new Map<string, { at: number; devices: Promise<string[]> }>();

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
			for (const claim of state.starting) starts.interrupted(claim);
		});
		return loaded;
	}

	async function update(next: SavedState): Promise<void> {
		state = next;
		// What was attached a moment ago may be what this change is about.
		tabs.clear();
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
		const hidden = new Set([...starts.labels(), ...state.starting.map((claim) => claim.label)]);
		const shown = leases.filter((lease) => lease.label === undefined || !hidden.has(lease.label));
		const matched = matchLeases(shown, { path: workspace.path, allPaths, sessionIds }, deps.realpath);
		const left = shown.filter((lease) => startedAs(lease.leaseId, workspace.id) && !matched.some(same(lease)));
		return [...matched, ...left.map((lease): MatchedLease => ({ ...lease, matchedBy: "started" }))];
	}

	const same = (lease: { leaseId: string }) => (other: { leaseId: string }) => other.leaseId === lease.leaseId;
	const startedAs = (leaseId: string, workspaceId: string): StartedDevice | undefined =>
		state.started.find((device) => device.leaseId === leaseId && device.workspaceId === workspaceId);

	/** Leases still in the workspace's tab though nothing ties them to it any more: only the panel can detach them. */
	function leftInTab(leases: readonly AgentLease[], matched: readonly MatchedLease[], workspaceId: string) {
		return leases.flatMap((lease): MatchedLease[] => {
			if (matched.some(same(lease))) return [];
			return tabOf(lease, workspaceId).kind === "open" ? [{ ...lease, matchedBy: "opened" }] : [];
		});
	}

	function tabOf(lease: AgentLease, workspaceId: string, down?: ReadonlySet<string>): DeviceTab {
		const reason = unsupportedReason(lease);
		if (reason) return { kind: "unsupported", reason };
		const found = state.open.find((device) => same(lease)(device) && device.workspaceId === workspaceId);
		const open = found && !found.ending && !closedInOrca.has(lease.leaseId) ? found : undefined;
		if (down?.has(lease.deviceId)) return { kind: "down", open: open !== undefined };
		return open ? { kind: "open", input: open.input } : { kind: "closed" };
	}

	/** The devices in a workspace's tab. Every poll asks, and each answer is a run of the orca CLI, so it is shared. */
	function inTab({ id, path }: Workspace): Promise<string[]> {
		const last = tabs.get(id);
		if (last && deps.now() - last.at < TAB_CHECK_MS) return last.devices;
		const devices = deps.orca
			.attachedDevices({ workspaceId: id, workspacePath: path })
			.then((attached) => (attached.success ? attached.data : []));
		tabs.set(id, { at: deps.now(), devices });
		return devices;
	}

	/** The workspace a lease belongs to, by the same rules that list it there. */
	async function homeOf(lease: AgentLease, all: Workspace[]): Promise<Workspace | undefined> {
		const local = all.filter((workspace) => workspace.host === undefined);
		const homes = await Promise.all(
			local.map(async (workspace) => ((await match([lease], { workspace, all })).length > 0 ? workspace : undefined))
		);
		return homes.find((workspace) => workspace !== undefined);
	}

	/** Devices Orca shows here on its own account: its tab can attach the last used one, leased or not. */
	async function foreignIn(
		scope: { workspace: Workspace; all: Workspace[] },
		leases: readonly AgentLease[],
		attached: readonly string[],
		names: RunningDevices["names"]
	): Promise<ForeignDevice[]> {
		return Promise.all(
			attached.map(async (deviceId): Promise<ForeignDevice> => {
				const lease = leases.find((other) => other.host === undefined && other.deviceId === deviceId);
				if (!lease) return { deviceId, name: names.get(deviceId) ?? deviceId, lease: { kind: "none" } };
				const home = await homeOf(lease, scope.all);
				return { deviceId, name: lease.name, lease: { kind: "leased", ...(home ? { workspace: home.name } : {}) } };
			})
		);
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
		const attached = await deps.orca.attachedDevices(device);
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
		await update({ ...state, open: rest, ended: [record, ...kept] });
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

	async function refreshInput(device: OpenDevice): Promise<void> {
		const input = await deps.readInput(device);
		if (input === undefined || input === device.input) return;
		await update({ ...state, open: state.open.map((other) => (other === device ? { ...device, input } : other)) });
	}

	async function refreshTabs(): Promise<void> {
		if (deps.now() - tabsCheckedAt < TAB_CHECK_MS) return;
		tabsCheckedAt = deps.now();
		for (const device of [...state.open]) {
			const { leaseId, deviceId } = device;
			// Not waited for together: a slow Orca must not leave the panel saying that taps work.
			const listed = deps.orca.attachedDevices(device);
			await refreshInput(device);
			const attached = await listed;
			if (!attached.success || attached.data.includes(deviceId) === !closedInOrca.has(leaseId)) continue;
			if (attached.data.includes(deviceId)) closedInOrca.delete(leaseId);
			else closedInOrca.add(leaseId);
			deps.onChange();
		}
	}

	/** Whether a started device is in front of someone: in its workspace's tab, or in a live view there. */
	function inUse({ leaseId, workspaceId }: StartedDevice): boolean {
		const isIt = (other: DeviceInput) => other.leaseId === leaseId && other.workspaceId === workspaceId;
		if (deps.viewing().some((view) => view.shown && isIt(view))) return true;
		return !closedInOrca.has(leaseId) && state.open.some((device) => !device.ending && isIt(device));
	}

	/** Keeps a started device for as long as it is in use; after that its lease runs out like any other. */
	async function extendStarted(): Promise<void> {
		for (const device of [...state.started]) {
			if (!inUse(device)) continue;
			const { leaseId } = device;
			if (deps.now() - (beatAt.get(leaseId) ?? Number.NEGATIVE_INFINITY) < HEARTBEAT_MS) continue;
			beatAt.set(leaseId, deps.now());
			const beat = await deps.heartbeat(leaseId);
			if (!beat.success) deps.log(`could not extend the lease of ${device.name}: ${beat.error}`);
		}
	}

	/**
	 * Closes the books on claims that were dropped, here or by a worker that is gone. Each has a process that undoes
	 * it; only once that is gone is a lease it left behind given back here.
	 */
	async function settleDropped(leases: readonly AgentLease[]): Promise<void> {
		const running = starts.labels();
		for (const { label, pid } of state.starting.filter((claim) => !running.includes(claim.label))) {
			if (pid !== undefined && deps.pidAlive(pid)) continue;
			const lease = leases.find((other) => other.label === label);
			if (lease && isPlaceholder(lease.deviceId)) continue;
			if (lease && !(await deps.release(lease.leaseId)).success) continue;
			await update({ ...state, starting: state.starting.filter((claim) => claim.label !== label) });
		}
	}

	async function check(): Promise<void> {
		if (state.open.length + state.started.length + state.starting.length === 0) return;
		const known = state.started;
		const listed = await deps.listLeases({ fresh: true });
		if (listed.success) {
			failures = 0;
			const over = known.filter((device) => !listed.data.some(same(device)));
			if (over.length > 0) await update({ ...state, started: state.started.filter((d) => !over.includes(d)) });
			await endFinished(listed.data);
			await settleDropped(listed.data);
			await refreshTabs();
			await extendStarted();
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
		const { leaseId, deviceId } = device;
		const rest = before.filter((other) => other.leaseId !== leaseId);
		const now = await deps.orca.attachedDevices(device);
		const shown = now.success ? now.data.includes(deviceId) : undefined;
		if (shown === false && !unanswered) return update({ ...state, open: rest });
		// Not known to be in the tab, unless it already was before this attach.
		if (!shown && rest.length === before.length) closedInOrca.add(leaseId);
		await update({ ...state, open: [...rest, device] });
	}

	async function open(input: OpenInput, { focus }: { focus: boolean }): Promise<OpenResult> {
		const found = await leaseFor(input);
		if (!found.success) return found;
		const { lease, workspace } = found.data;
		if (unsupportedReason(lease)) return fail("unsupported", "Orca's emulator tab cannot show this device.");
		if (state.open.some((device) => device.deviceId === lease.deviceId && device.ending)) {
			return fail("unavailable", "Orca is still detaching this device from its last lease. Try again in a moment.");
		}
		// Orca would boot it, and nobody asked for that.
		if ((await deps.running([lease])).down.has(lease.deviceId)) {
			return fail("not-running", "This device is not running, so there is nothing to show.");
		}
		if (input.unlessHeld && hasLiveView(lease.matchedBy) && (await deps.readInput(lease)) === "device-hub") {
			return ok({ input: "device-hub", attached: false });
		}

		const before = state.open;
		const { leaseId, deviceId, platform, name, expiry } = lease;
		// A device that is not in the tab is not replaced by this one, so it stays watched.
		const others = before.filter(
			(device) =>
				device.leaseId !== leaseId && (device.workspaceId !== workspace.id || closedInOrca.has(device.leaseId))
		);
		const target = { deviceId, workspaceId: workspace.id, workspacePath: workspace.path };
		const lastInput = before.find((device) => device.leaseId === leaseId)?.input ?? "ready";
		const opened: OpenDevice = { leaseId, platform, name, expiry, ...target, input: lastInput };
		// Saved first: if the worker dies while Orca attaches, the next one still knows to detach.
		await update({ ...state, open: [...others, opened] });
		const attached = await deps.orca.attach(target, { focus });
		if (!attached.success) {
			await attachFailed(opened, before, attached.unanswered);
			return { success: false, error: attached.error };
		}

		closedInOrca.delete(leaseId);
		openedAt.set(workspace.id, deps.now());
		const tabInput = (await deps.readInput(lease)) ?? lastInput;
		const ended = state.ended.filter((old) => old.workspaceId !== workspace.id || old.deviceId !== deviceId);
		await update({ ...state, open: [...others, { ...opened, input: tabInput }], ended });
		return ok({ input: tabInput });
	}

	async function close({ leaseId, workspaceId }: DeviceInput): Promise<CloseResult> {
		const device = state.open.find((other) => other.leaseId === leaseId && other.workspaceId === workspaceId);
		if (!device) return NOT_LEASED;
		if (!(await detach(device))) return fail("orca-failed", "Orca could not detach the device.");
		await update({ ...state, open: state.open.filter((other) => other !== device) });
		return ok(null);
	}

	async function stop({ leaseId, workspaceId }: DeviceInput): Promise<CloseResult> {
		if (!startedAs(leaseId, workspaceId)) return NOT_STARTED;
		const forget = () =>
			update({
				...state,
				open: state.open.filter((device) => device.leaseId !== leaseId),
				started: state.started.filter((device) => device.leaseId !== leaseId),
			});
		for (const device of state.open.filter((other) => other.leaseId === leaseId)) {
			if (!(await detach(device))) return fail("orca-failed", "Orca could not detach the device, so it still runs.");
		}
		const listed = await deps.listLeases({ fresh: true });
		if (!listed.success) return fail("unavailable", "warden did not answer, so the device still runs.");
		if (!listed.data.some((lease) => lease.leaseId === leaseId)) {
			await forget();
			return NOT_LEASED;
		}
		const released = await deps.release(leaseId);
		if (!released.success) return fail("warden-failed", released.error);
		for (const note of released.data.notes) deps.log(note);
		await forget();
		// The panel asks at once, and must not be told what was true before.
		await deps.listLeases({ fresh: true });
		return ok(null);
	}

	/** Whether a device was opened in the workspace after `since`, by the person or by a start. */
	const openedAfter = (workspaceId: string, since: number): boolean =>
		(openedAt.get(workspaceId) ?? Number.NEGATIVE_INFINITY) > since ||
		deps.viewing().some((view) => view.workspaceId === workspaceId && view.since > since);

	/**
	 * Opens a started device unless another was opened meanwhile: in the tab, or live while Device Hub holds its input.
	 * Live only where the person can see it, so a page on screen has to take it; else the tab has it after all.
	 */
	async function land({ workspace, since }: StartRequest, { leaseId, name }: ClaimedDevice): Promise<void> {
		const input: DeviceInput = { leaseId, workspaceId: workspace.id };
		const inTab = (unlessHeld: boolean) =>
			exclusive(async () => {
				if (openedAfter(workspace.id, since)) return undefined;
				const focus = (await deps.focusedWorkspace().catch(() => undefined)) === workspace.id;
				const opened = await open({ ...input, unlessHeld: unlessHeld && focus }, { focus });
				if (!opened.success) deps.log(`could not open ${name}: ${opened.error.message}`);
				return opened;
			});
		const claim = () => {
			if (openedAfter(workspace.id, since)) return false;
			openedAt.set(workspace.id, deps.now());
			return true;
		};
		const opened = await inTab(true);
		if (!opened?.success || opened.data.attached !== false) return;
		// Not in line: the page's live view asks for the lease, which is.
		if ((await deps.hasLiveViews()) && (await deps.offerLive({ ...input, name }, claim))) return;
		await inTab(false);
	}

	async function viewed({ leaseId, workspaceId }: DeviceInput): Promise<void> {
		openedAt.set(workspaceId, deps.now());
		// At once: with nothing in the tab the next look may come after a lease that was about to end.
		if (startedAs(leaseId, workspaceId)) await exclusive(check);
	}

	const starts = createStarts({
		now: deps.now,
		newLabel: deps.newLabel,
		onChange: deps.onChange,
		log: deps.log,
		queuePlace: deps.queuePlace,
		claim: async (request) => {
			const ids = await deps.sessionIds(request.workspace.id).catch(() => []);
			const [only, ...others] = new Set(ids);
			return deps.claim(request, others.length === 0 ? only : undefined);
		},
		began: ({ label, platform, workspace, pid }) => {
			const claim = { label, platform, workspaceId: workspace.id, ...(pid === undefined ? {} : { pid }) };
			return update({ ...state, starting: [...state.starting, claim] });
		},
		// One save: a worker that dies around it either still has the claim to undo, or has the device.
		ready: ({ label, platform, workspace }, device) =>
			update({
				...state,
				started: [...state.started, { ...device, platform, workspaceId: workspace.id }],
				starting: state.starting.filter((claim) => claim.label !== label),
			}),
		undone: () => exclusive(check),
		show: (request, device) =>
			land(request, device).catch((error) => deps.log(`could not open ${device.name}: ${messageOf(error)}`)),
	});

	async function start({ workspaceId, platform }: StartInput): Promise<StartResult> {
		if (!deps.startable.includes(platform)) return fail("unsupported", "This machine cannot run that device.");
		await ready();
		const scope = await resolve(workspaceId);
		if (!scope.success || scope.data.workspace.host !== undefined) {
			return fail("unavailable", "Devices can only be started for a workspace on this machine.");
		}
		const { id, path } = scope.data.workspace;
		starts.start({ id, path }, platform);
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
		const [listed, attached] = await Promise.all([deps.listLeases({ fresh: false }), inTab(workspace)]);
		if (!listed.success) return { kind: "problem", problem: listed.error };
		const matched = await match(listed.data, scope.data);
		const cards = [...matched, ...leftInTab(listed.data, matched, workspace.id)];
		const own = [
			...cards.filter((lease) => lease.host === undefined),
			...state.open.filter((device) => device.workspaceId === workspace.id),
		];
		const strange = attached.filter((deviceId) => !own.some((device) => device.deviceId === deviceId));
		const { down, names } = await deps.running([
			...cards.filter((lease) => !unsupportedReason(lease)),
			...strange.map((deviceId): LocalDevice => ({ platform: UDID.test(deviceId) ? "ios" : "android", deviceId })),
		]);
		const devices = cards.map(
			(lease): DeviceCard => ({
				leaseId: lease.leaseId,
				name: lease.name,
				platform: lease.platform,
				...(lease.label ? { label: lease.label } : {}),
				...(lease.host ? { host: lease.host } : {}),
				matchedBy: lease.matchedBy,
				expiry: lease.expiry,
				tab: tabOf(lease, workspace.id, down),
				startedHere: startedAs(lease.leaseId, workspace.id) !== undefined,
			})
		);
		return {
			kind: "ready",
			workspaceId: workspace.id,
			workspaceName: workspace.name,
			devices,
			ended: endedIn(workspace.id),
			startable: deps.startable,
			starts: await starts.of(workspace.id),
			foreign: await foreignIn(scope.data, listed.data, strange, names),
		};
	}

	return {
		snapshot,
		open: (input) => exclusive(() => open(input, { focus: true })),
		viewed,
		leaseFor: (input) => exclusive(() => leaseFor(input)),
		close: (input) => exclusive(() => close(input)),
		stop: (input) => exclusive(() => stop(input)),
		// Not in line with the rest: opening a device can take a minute, and these answer at once.
		start,
		cancelStart: async ({ workspaceId, platform }) => {
			starts.cancel(workspaceId, platform);
			return ok(null);
		},
		dismissStart: async ({ workspaceId, platform }) => {
			starts.dismiss(workspaceId, platform);
			return ok(null);
		},
		check: () => exclusive(check),
		watching: () => state.open.length > 0,
		letGo: async () => {
			starts.letGo();
			await Promise.all(state.open.map(detach));
		},
	};
}
