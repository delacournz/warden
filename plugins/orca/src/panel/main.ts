import { LIVE, type LiveOffer, OFFER_EVENT } from "../live-protocol";
import type { JsonValue, OrcaFrame } from "../orca-api";
import {
	CHANGED_EVENT,
	type CloseResult,
	type OpenResult,
	REQUESTS,
	type Snapshot,
	type StartResult,
} from "../protocol";
import { createLiveScreen } from "./live/screen";
import { onScreen, takeOffer } from "./live/take-offer";
import { createPanel } from "./render";
import { type ActionKind, type Busy, errorsAfter, toView } from "./view-model";

declare const orca: OrcaFrame;

const POLL_MS = 2_000;
/** After a live view broke: a device that is shut down on release goes first, and its lease some seconds later. */
const BROKEN_POLL_MS = 700;
const TICK_MS = 1_000;
/** Many frames, and well within the time the worker waits for an answer. */
const SEEN_MS = 300;
/** Attaching starts Orca's helper, which can take a while on a busy Mac. */
const ACTION_TIMEOUT_MS = 90_000;

const root = document.getElementById("root");
const liveRoot = document.getElementById("live");
const spoken = document.getElementById("spoken");
const show = root && spoken ? createPanel({ root, spoken }, (kind, target) => void act(kind, target)) : undefined;
let workspaceId: string | undefined;
let snapshot: Snapshot | undefined;
let busy: Busy | undefined;
let errors: Record<string, string> = {};
let latest = 0;
/** Which question the snapshot on show answers. */
let shown = 0;

/** The live view takes the list's place while it shows a device. */
const live = root && liveRoot ? createLiveScreen({ list: root, root: liveRoot, orca, openTab }) : undefined;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const draw = () => show?.(toView({ snapshot, now: Date.now(), busy, errors }));

/** The worker answers these requests with the types in `protocol.ts`; both are built from it together. */
const ask = async <T>(name: string, input: JsonValue, timeoutMs = 15_000): Promise<T> =>
	(await orca.plugin.request(name, input, { timeoutMs })) as T;

async function refresh(): Promise<void> {
	latest += 1;
	const current = latest;
	const asked = workspaceId;
	let next: Snapshot;
	try {
		next = await ask<Snapshot>(REQUESTS.snapshot, workspaceId ? { workspaceId } : {});
	} catch (error) {
		next = { kind: "problem", problem: { code: "warden-failed", message: messageOf(error) } };
	}
	// Not only the latest: on a busy Mac an answer takes longer than a poll, and none would ever show.
	if (asked !== workspaceId || current < shown) return;
	shown = current;
	errors = errorsAfter(errors, snapshot, next);
	snapshot = next;
	if (next.kind === "ready") live?.leased(next.devices.map(({ leaseId }) => leaseId));
	draw();
}

/** The request behind a button, and what names its device or start. */
const REQUEST_OF: Record<Exclude<ActionKind, "live">, { name: string; field: "leaseId" | "platform" }> = {
	open: { name: REQUESTS.open, field: "leaseId" },
	show: { name: REQUESTS.open, field: "leaseId" },
	close: { name: REQUESTS.close, field: "leaseId" },
	stop: { name: REQUESTS.stop, field: "leaseId" },
	start: { name: REQUESTS.start, field: "platform" },
	cancel: { name: REQUESTS.cancel, field: "platform" },
	dismiss: { name: REQUESTS.dismiss, field: "platform" },
};

function showLive(leaseId: string): void {
	if (snapshot?.kind !== "ready") return;
	const { workspaceId, devices } = snapshot;
	const name = devices.find((device) => device.leaseId === leaseId)?.name ?? "device";
	live?.start({ workspaceId, leaseId, name });
}

/** Orca's emulator tab, also when it can only show the device. */
function openTab(leaseId: string): void {
	void act("show", leaseId);
}

async function act(kind: ActionKind, target: string): Promise<void> {
	if (busy || snapshot?.kind !== "ready") return;
	if (kind === "live") return showLive(target);
	const { name, field } = REQUEST_OF[kind];
	const input: Record<string, JsonValue> = { [field]: target, workspaceId: snapshot.workspaceId };
	if (kind === "open") input.unlessHeld = true;
	busy = { kind, target };
	errors = {};
	draw();
	try {
		const result = await ask<OpenResult | CloseResult | StartResult>(name, input, ACTION_TIMEOUT_MS);
		if (!result.success) errors = { [target]: result.error.message };
		// Device Hub holds the simulator's input: Orca's tab was left alone, and the live view takes taps.
		else if (result.data?.attached === false) showLive(target);
	} catch (error) {
		errors = { [target]: messageOf(error) };
	}
	// Still busy until the answer shows: the button that was pressed must not come back for a moment.
	await refresh();
	busy = undefined;
	draw();
}

// Orca sends the current workspace at once, then every change.
orca.on("workspace.changed", ({ context }) => {
	if (context?.workspaceId !== workspaceId) {
		errors = {};
		live?.stop();
	}
	workspaceId = context?.workspaceId;
	void refresh();
});
orca.plugin.on(CHANGED_EVENT, () => void refresh());
orca.plugin.on(OFFER_EVENT, (payload) => {
	if (!live) return;
	void takeOffer(payload as unknown as LiveOffer, {
		workspaceId: () => workspaceId,
		opening: () => busy?.kind === "open" || busy?.kind === "show",
		seen: () =>
			onScreen({
				visible: () => document.visibilityState === "visible",
				nextFrame: (run) => void requestAnimationFrame(run),
				waitMs: SEEN_MS,
			}),
		take: ({ workspaceId: id, leaseId }) => ask<boolean>(LIVE.take, { workspaceId: id, leaseId }),
		show: live.start,
	});
});
setInterval(() => void refresh(), POLL_MS);
setInterval(() => {
	if (live?.broken()) void refresh();
}, BROKEN_POLL_MS);
setInterval(draw, TICK_MS);
draw();
