import type { JsonValue, OrcaFrame } from "../orca-api";
import { CHANGED_EVENT, type CloseResult, type OpenResult, REQUESTS, type Snapshot } from "../protocol";
import { render } from "./render";
import { type ActionKind, type Busy, toView } from "./view-model";

declare const orca: OrcaFrame;

const POLL_MS = 2_000;
const TICK_MS = 1_000;
/** Attaching starts Orca's helper, which can take a while on a busy Mac. */
const ACTION_TIMEOUT_MS = 90_000;

const root = document.getElementById("root");
let workspaceId: string | undefined;
let snapshot: Snapshot | undefined;
let busy: Busy | undefined;
let errors: Record<string, string> = {};
let latest = 0;
let drawn = "";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Redraws only when something visible changed, so a click never lands on a button that was just replaced. */
function draw(): void {
	const view = toView({ snapshot, now: Date.now(), busy, errors });
	const key = JSON.stringify(view);
	if (!root || key === drawn) return;
	drawn = key;
	render(root, view, (kind, leaseId) => void act(kind, leaseId));
}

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
	snapshot = next;
	draw();
}

async function act(kind: ActionKind, leaseId: string): Promise<void> {
	if (busy || snapshot?.kind !== "ready") return;
	const input = { leaseId, workspaceId: snapshot.workspaceId };
	busy = { kind, leaseId };
	errors = {};
	draw();
	try {
		const result = await ask<OpenResult | CloseResult>(REQUESTS[kind], input, ACTION_TIMEOUT_MS);
		if (!result.success) errors = { [leaseId]: result.error.message };
	} catch (error) {
		errors = { [leaseId]: messageOf(error) };
	}
	busy = undefined;
	await refresh();
	draw();
}

// Orca sends the current workspace at once, then every change.
orca.on("workspace.changed", ({ context }) => {
	if (context?.workspaceId !== workspaceId) errors = {};
	workspaceId = context?.workspaceId;
	void refresh();
});
orca.plugin.on(CHANGED_EVENT, () => void refresh());
setInterval(() => void refresh(), POLL_MS);
setInterval(draw, TICK_MS);
draw();
