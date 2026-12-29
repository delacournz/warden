import type { JsonValue, OrcaFrame } from "../orca-api";
import { CHANGED_EVENT, type CloseResult, type OpenResult, REQUESTS, type Snapshot } from "../protocol";
import { createLiveScreen } from "./live/screen";
import { createPanel } from "./render";
import { type ActionKind, type Busy, errorsAfter, toView } from "./view-model";

declare const orca: OrcaFrame;

const POLL_MS = 2_000;
const TICK_MS = 1_000;
/** Attaching starts Orca's helper, which can take a while on a busy Mac. */
const ACTION_TIMEOUT_MS = 90_000;

const root = document.getElementById("root");
const liveRoot = document.getElementById("live");
const spoken = document.getElementById("spoken");
const show = root && spoken ? createPanel({ root, spoken }, (kind, leaseId) => void act(kind, leaseId)) : undefined;
let workspaceId: string | undefined;
let snapshot: Snapshot | undefined;
let busy: Busy | undefined;
let errors: Record<string, string> = {};
let latest = 0;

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
	let next: Snapshot;
	try {
		next = await ask<Snapshot>(REQUESTS.snapshot, workspaceId ? { workspaceId } : {});
	} catch (error) {
		next = { kind: "problem", problem: { code: "warden-failed", message: messageOf(error) } };
	}
	if (current !== latest) return;
	errors = errorsAfter(errors, snapshot, next);
	snapshot = next;
	if (next.kind === "ready") live?.leased(next.devices.map(({ leaseId }) => leaseId));
	draw();
}

/** Orca's emulator tab, also when it can only show the device. */
function openTab(leaseId: string): void {
	void act("open", leaseId, false);
}

async function act(kind: ActionKind, leaseId: string, unlessHeld = true): Promise<void> {
	if (busy || snapshot?.kind !== "ready") return;
	const { workspaceId, devices } = snapshot;
	const showLive = () =>
		live?.start({ workspaceId, leaseId, name: devices.find((device) => device.leaseId === leaseId)?.name ?? "device" });
	if (kind === "live") return showLive();
	const input = { leaseId, workspaceId, ...(kind === "open" ? { unlessHeld } : {}) };
	busy = { kind, leaseId };
	errors = {};
	draw();
	try {
		const result = await ask<OpenResult | CloseResult>(REQUESTS[kind], input, ACTION_TIMEOUT_MS);
		if (!result.success) errors = { [leaseId]: result.error.message };
		// Device Hub holds the simulator's input: Orca's tab was left alone, and the live view takes taps.
		else if (result.data?.attached === false) showLive();
	} catch (error) {
		errors = { [leaseId]: messageOf(error) };
	}
	busy = undefined;
	await refresh();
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
setInterval(() => void refresh(), POLL_MS);
setInterval(draw, TICK_MS);
draw();
