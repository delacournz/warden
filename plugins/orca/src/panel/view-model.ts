import type {
	DeviceCard,
	DeviceStart,
	EndedDevice,
	EndReason,
	Expiry,
	ForeignDevice,
	Platform,
	Snapshot,
	SnapshotProblem,
	TabInput,
} from "../protocol";
import { hasLiveView } from "../protocol";

/** `live`: warden's own picture in this panel, instead of Orca's emulator tab. */
type DeviceAction = "open" | "show" | "live" | "close" | "stop";
type StartAction = "start" | "cancel" | "dismiss";
export type ActionKind = DeviceAction | StartAction;
/** `target`: the lease id a device action is for, or the platform of a start. */
export type Busy = { target: string; kind: Exclude<ActionKind, "live"> };
export type ViewState = {
	/** Undefined until the worker first answers. */
	snapshot: Snapshot | undefined;
	now: number;
	/** The request in flight. */
	busy: Busy | undefined;
	/** The last refusal per lease id. */
	errors: Readonly<Record<string, string>>;
};

export type Message = { title: string; detail?: string; command?: string };
export type Status = { tone: "good" | "warning" | "bad" | "muted"; text: string };
export type Action = { kind: ActionKind; target: string; label: string; primary: boolean; disabled: boolean };
export type CardView = {
	leaseId: string;
	name: string;
	about: string;
	time: { text: string; urgent: boolean };
	open: boolean;
	status?: Status;
	actions: Action[];
};
export type EndedView = { leaseId: string; name: string; text: string };
/** One platform's start: its button, or how the start goes. `clock`: how long it has taken. */
export type StartView = {
	platform: Platform;
	tone: "muted" | "bad";
	text?: string;
	clock?: string;
	actions: Action[];
};
export type View = {
	/** The workspace the list is for. */
	workspace?: string;
	message?: Message;
	/** Devices in the tab that are not this workspace's. */
	foreign: string[];
	notice?: string;
	cards: CardView[];
	starts: StartView[];
	hint?: string;
	ended: EndedView[];
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DEVICE_HUB = "Xcode's Device Hub holds this simulator's input, so taps in the emulator tab do nothing.";

export function timeLeft(expiry: Expiry, now: number): CardView["time"] {
	if (expiry.kind === "held") {
		const terminal = expiry.by === "terminal";
		return { text: terminal ? "Reserved until its terminal closes" : "held by a running command", urgent: false };
	}
	const ms = expiry.at - now;
	if (ms <= 0) return { text: "ending now", urgent: true };
	const minutes = Math.floor(ms / MINUTE);
	const seconds = Math.floor((ms % MINUTE) / 1000);
	if (ms >= HOUR) return { text: `${Math.floor(ms / HOUR)} h ${minutes % 60} min left`, urgent: false };
	if (minutes > 0) return { text: `${minutes} min ${seconds} s left`, urgent: false };
	return { text: `${seconds} s left`, urgent: true };
}

function problemMessage(problem: SnapshotProblem): Message {
	switch (problem.code) {
		case "no-workspace":
			return { title: "No workspace open", detail: "Open a workspace to see the devices its agents lease." };
		case "remote-workspace":
			return {
				title: "This workspace is on another machine",
				detail: `Its agents run on ${problem.host}. Devices leased there are not visible here.`,
			};
		case "no-warden":
			return {
				title: "warden was not found",
				detail: "Install it, or set its path in this plugin's settings:",
				command: "npm i -g @delacour/warden",
			};
		case "warden-failed":
			return { title: "warden did not answer", detail: problem.message };
	}
}

function about(card: DeviceCard): string {
	return [
		card.platform === "ios" ? "iOS" : "Android",
		card.startedHere ? "started here" : card.label,
		card.host && `on ${card.host}`,
		card.matchedBy === "cwd" && !card.startedHere && "matched by folder",
		card.matchedBy === "opened" && "its agent is gone",
	]
		.filter(Boolean)
		.join(" · ");
}

function statusOf({ tab, host, platform, matchedBy }: DeviceCard, error: string | undefined): Status | undefined {
	if (error) return { tone: "bad", text: error };
	switch (tab.kind) {
		case "closed":
			return undefined;
		case "open":
			return tab.input === "device-hub"
				? { tone: "warning", text: hasLiveView(matchedBy) ? `${DEVICE_HUB} They work in the live view.` : DEVICE_HUB }
				: { tone: "good", text: "Open in the Mobile Emulator tab." };
		case "down": {
			const device = platform === "ios" ? "simulator" : "emulator";
			return { tone: "warning", text: `Not running: its ${device} is shut down or still starting.` };
		}
		case "unsupported":
			return {
				tone: "muted",
				text:
					tab.reason === "other-machine"
						? `Runs on ${host ?? "another machine"}, so the Mobile Emulator tab cannot show it. Use warden view.`
						: "A real iPhone: the Mobile Emulator tab shows simulators only.",
			};
	}
}

const isBusy = (busy: Busy | undefined, kind: ActionKind, target: string) =>
	busy?.kind === kind && busy.target === target;

function actionsOf(card: DeviceCard, someOpen: boolean, busy: Busy | undefined): Action[] {
	const { tab, leaseId, startedHere } = card;
	const action = (kind: DeviceAction, label: string, doing: string, primary = false): Action => ({
		kind,
		target: leaseId,
		label: isBusy(busy, kind, leaseId) ? doing : label,
		primary,
		disabled: busy !== undefined,
	});
	const live = (label: string, primary = false) =>
		hasLiveView(card.matchedBy) ? [action("live", label, label, primary)] : [];
	const detach = action("close", "Detach", "Detaching…");
	const whenOpen = (input: TabInput): Action[] => {
		// Anything but detaching needs a lease that is still this workspace's.
		if (card.matchedBy === "opened") return [detach];
		const switchTo = input === "device-hub" ? live("Switch to live view", true) : [];
		const show = action("show", "Show", "Showing…", switchTo.length === 0);
		return [...switchTo, show, ...(input === "device-hub" ? [] : live("Live view")), detach];
	};
	const inTab = (): Action[] => {
		switch (tab.kind) {
			case "unsupported":
				return [];
			case "closed":
				return [action("open", someOpen ? "Open instead" : "Open", "Opening…", true), ...live("Live view")];
			case "down":
				return tab.open ? [detach] : [];
			case "open":
				return whenOpen(tab.input);
		}
	};
	return startedHere ? [...inTab(), action("stop", "Stop", "Stopping…")] : inTab();
}

const DEVICE_NAME: Record<Platform, string> = { ios: "iPhone", android: "Android" };
/** A second click of a double click on Start must not land on the Cancel that takes its place. */
const CANCEL_AFTER_MS = 1_000;

/** warden's coded claim errors that say more about its flags than about what to do here. */
const CLAIM_ERRORS: Partial<Record<string, string>> = {
	NO_CAPACITY: "This Mac has no room for another device. Stop one and try again.",
	QUEUE_TIMEOUT: "It waited too long for room on this Mac. Stop a device and try again.",
	NO_DEVICE: "Every device warden may use is taken. Stop one and try again.",
	RUNTIME_MISSING: "No matching system image is installed. Add one in Xcode or Android Studio.",
	HEALTH_FAILED: "The devices warden tried did not start up properly. Try again.",
};

function failureText(platform: Platform, message: string): string {
	const [, code = "", rest = message] = /^([A-Z_]+)(?:\[[a-z-]+\])?: ([\s\S]*)$/.exec(message) ?? [];
	const words = CLAIM_ERRORS[code] ?? rest.charAt(0).toUpperCase() + rest.slice(1);
	return `${DEVICE_NAME[platform]} did not start. ${words}`;
}

function placeInLine(position: number | undefined): string {
	if (position === undefined) return "";
	if (position === 1) return ", next in line";
	const teen = position % 100 >= 11 && position % 100 <= 13;
	const suffix = (!teen && { 1: "st", 2: "nd", 3: "rd" }[position % 10]) || "th";
	return `, ${position}${suffix} in line`;
}

function elapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function startView(
	platform: Platform,
	start: DeviceStart | undefined,
	{ now, busy, primary }: { now: number; busy: Busy | undefined; primary: boolean }
): StartView {
	const name = DEVICE_NAME[platform];
	const action = (kind: StartAction, label: string, options: { primary?: boolean; early?: boolean } = {}): Action => ({
		kind,
		target: platform,
		label,
		primary: options.primary ?? false,
		disabled: busy !== undefined || options.early === true,
	});
	switch (start?.status.kind) {
		case undefined:
			return { platform, tone: "muted", actions: [action("start", `Start ${name}`, { primary })] };
		case "starting": {
			const { since, queue } = start.status;
			const text = queue
				? `${name} is waiting for room on this Mac${placeInLine(queue.position)}.`
				: `Starting ${name}…`;
			const cancel = action("cancel", "Cancel", { early: now - since < CANCEL_AFTER_MS });
			return { platform, tone: "muted", text, clock: elapsed(now - since), actions: [cancel] };
		}
		case "cancelling":
			return { platform, tone: "muted", text: `Cancelling ${name}…`, actions: [] };
		case "failed":
			return {
				platform,
				tone: "bad",
				text: failureText(platform, start.status.message),
				actions: [action("start", "Try again"), action("dismiss", "Dismiss")],
			};
	}
}

function foreignText({ name, lease }: ForeignDevice): string {
	const where = `${name} is in the Mobile Emulator tab, but`;
	if (lease.kind === "none") return `${where} nothing reserves it: any agent may claim it.`;
	return `${where} it is leased in ${lease.workspace ?? "another workspace"}.`;
}

const REASONS: Record<EndReason, string> = {
	released: "Released",
	expired: "Lease expired",
	reassigned: "Leased by another session",
	unknown: "warden stopped answering",
};

function endedView({ leaseId, name, reason, endedAt, detach }: EndedDevice, now: number): EndedView {
	const minutes = Math.floor((now - endedAt) / MINUTE);
	const when = minutes < 1 ? "just now" : `${minutes} min ago`;
	const tab = detach === "done" ? "Detached from the Mobile Emulator tab." : "Orca has not detached it yet; retrying.";
	return { leaseId, name, text: `${REASONS[reason]} ${when}. ${tab}` };
}

function noticeFor(devices: readonly DeviceCard[]): string | undefined {
	const showable = devices.filter((device) => device.tab.kind !== "unsupported");
	if (showable.length < 2) return undefined;
	const open = showable.find((device) => device.tab.kind === "open");
	const effect = open
		? `Opening another replaces ${open.name} in the Mobile Emulator tab.`
		: "Opening another replaces it.";
	return `A workspace shows one device at a time. ${effect}`;
}

/** What a view looks like apart from its clocks, which tick in place: while this is the same, no button is replaced. */
export function layoutOf({ cards, ended, starts, ...rest }: View): string {
	return JSON.stringify({
		...rest,
		starts: starts.map(({ clock: _, ...start }) => start),
		cards: cards.map(({ time: _, ...card }) => card),
		ended: ended.map(({ text: _, ...device }) => device),
	});
}

/** What a screen reader hears when it changes: messages and statuses, never the countdown. */
export function spokenOf({ message, foreign, cards, starts }: View): string {
	const statuses = cards.flatMap(({ name, status }) => (status ? [`${name}: ${status.text}`] : []));
	return [message?.title, message?.detail, ...foreign, ...statuses, ...starts.map(({ text }) => text)]
		.filter(Boolean)
		.join(" ");
}

const openIn = (snapshot: Snapshot | undefined): string[] =>
	snapshot?.kind === "ready"
		? snapshot.devices.filter(({ tab }) => tab.kind === "open").map(({ leaseId }) => leaseId)
		: [];

/** The errors that still hold: a device that has opened since, after a slow attach, has nothing left to report. */
export function errorsAfter(
	errors: ViewState["errors"],
	before: Snapshot | undefined,
	after: Snapshot
): Record<string, string> {
	const wasOpen = openIn(before);
	const opened = openIn(after).filter((leaseId) => !wasOpen.includes(leaseId));
	return Object.fromEntries(Object.entries(errors).filter(([leaseId]) => !opened.includes(leaseId)));
}

/** Everything the panel shows, as data. */
export function toView({ snapshot, now, busy, errors }: ViewState): View {
	const nothing = { foreign: [], cards: [], starts: [], ended: [] };
	if (!snapshot) return { message: { title: "Loading…" }, ...nothing };
	if (snapshot.kind === "problem") return { message: problemMessage(snapshot.problem), ...nothing };
	const { devices, ended, starts } = snapshot;
	const empty = devices.length === 0;
	const notice = noticeFor(devices);
	return {
		workspace: snapshot.workspaceName,
		...(empty ? { message: { title: "No device leased in this workspace" } } : {}),
		foreign: snapshot.foreign.map(foreignText),
		...(notice ? { notice } : {}),
		cards: devices.map((device): CardView => {
			const status = statusOf(device, errors[device.leaseId]);
			const someOpen = devices.some((other) => other !== device && other.tab.kind === "open");
			return {
				leaseId: device.leaseId,
				name: device.name,
				about: about(device),
				time: timeLeft(device.expiry, now),
				open: device.tab.kind === "open",
				...(status ? { status } : {}),
				actions: actionsOf(device, someOpen, busy),
			};
		}),
		starts: snapshot.startable.map((platform) =>
			startView(
				platform,
				starts.find((start) => start.platform === platform),
				{ now, busy, primary: empty }
			)
		),
		...(empty ? { hint: "Devices your agents claim here show up too." } : {}),
		ended: ended.map((device) => endedView(device, now)),
	};
}
