import type { DeviceCard, EndedDevice, EndReason, Expiry, Snapshot, SnapshotProblem } from "../protocol";

/** `live`: warden's own picture in this panel, instead of Orca's emulator tab. */
export type ActionKind = "open" | "live" | "close";
export type Busy = { leaseId: string; kind: Exclude<ActionKind, "live"> };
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
export type Action = { kind: ActionKind; label: string; disabled: boolean; primary?: true };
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
export type View = { message?: Message; notice?: string; cards: CardView[]; ended: EndedView[] };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DEVICE_HUB = "Xcode's Device Hub holds this simulator's input, so taps in the emulator tab do nothing.";

export function timeLeft(expiry: Expiry, now: number): CardView["time"] {
	if (expiry.kind === "held") return { text: "held by a running command", urgent: false };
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
		card.label,
		card.host && `on ${card.host}`,
		card.matchedBy === "cwd" && "matched by folder",
		card.matchedBy === "opened" && "its agent is gone",
	]
		.filter(Boolean)
		.join(" · ");
}

function statusOf({ tab, host, matchedBy }: DeviceCard, error: string | undefined): Status | undefined {
	if (error) return { tone: "bad", text: error };
	switch (tab.kind) {
		case "closed":
			return undefined;
		case "open":
			return tab.input === "device-hub"
				? { tone: "warning", text: matchedBy === "opened" ? DEVICE_HUB : `${DEVICE_HUB} The live view takes them.` }
				: { tone: "good", text: "Open in this workspace's emulator tab." };
		case "unsupported":
			return {
				tone: "muted",
				text:
					tab.reason === "other-machine"
						? `Runs on ${host ?? "another machine"}, so Orca's emulator tab cannot show it. Use warden view.`
						: "A real iPhone: Orca's emulator tab shows simulators only.",
			};
	}
}

function actionsOf({ tab, leaseId, matchedBy }: DeviceCard, someOpen: boolean, busy: Busy | undefined): Action[] {
	const action = (kind: Busy["kind"], label: string, doing: string): Action => ({
		kind,
		label: busy?.leaseId === leaseId && busy.kind === kind ? doing : label,
		disabled: busy !== undefined,
	});
	// A live view needs a lease that is still this workspace's.
	const live = (action: Pick<Action, "label" | "primary">): Action[] =>
		matchedBy === "opened" ? [] : [{ kind: "live", disabled: busy !== undefined, ...action }];
	switch (tab.kind) {
		case "unsupported":
			return [];
		case "closed":
			return [action("open", someOpen ? "Open instead" : "Open", "Opening…"), ...live({ label: "Live view" })];
		case "open": {
			const held = tab.input === "device-hub";
			return [
				...live(held ? { label: "Switch to live view", primary: true } : { label: "Live view" }),
				action("close", "Detach", "Detaching…"),
			];
		}
	}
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
	const tab = detach === "done" ? "Detached from the emulator tab." : "Orca has not detached it yet; retrying.";
	return { leaseId, name, text: `${REASONS[reason]} ${when}. ${tab}` };
}

function noticeFor(devices: readonly DeviceCard[]): string | undefined {
	const showable = devices.filter((device) => device.tab.kind !== "unsupported");
	if (showable.length < 2) return undefined;
	const open = showable.find((device) => device.tab.kind === "open");
	const effect = open ? `Opening another replaces ${open.name} in the emulator tab.` : "Opening another replaces it.";
	return `A workspace shows one device at a time. ${effect}`;
}

/** What a view looks like apart from its clocks, which tick in place: while this is the same, no button is replaced. */
export function layoutOf({ cards, ended, ...rest }: View): string {
	return JSON.stringify({
		...rest,
		cards: cards.map(({ time: _, ...card }) => card),
		ended: ended.map(({ text: _, ...device }) => device),
	});
}

/** What a screen reader hears when it changes: messages and statuses, never the countdown. */
export function spokenOf({ message, cards }: View): string {
	const statuses = cards.flatMap(({ name, status }) => (status ? [`${name}: ${status.text}`] : []));
	return [message?.title, message?.detail, ...statuses].filter(Boolean).join(" ");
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
	if (!snapshot) return { message: { title: "Loading…" }, cards: [], ended: [] };
	if (snapshot.kind === "problem") return { message: problemMessage(snapshot.problem), cards: [], ended: [] };
	const { devices, ended } = snapshot;
	const notice = noticeFor(devices);
	return {
		...(devices.length === 0
			? {
					message: {
						title: "No device leased in this workspace",
						detail: "Devices appear here when an agent in this workspace claims one:",
						command: "warden claim ios",
					},
				}
			: {}),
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
		ended: ended.map((device) => endedView(device, now)),
	};
}
