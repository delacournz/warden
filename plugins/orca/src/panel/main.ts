import type { JsonValue, OrcaFrame } from "../orca-api";
import {
	CHANGED_EVENT,
	type CloseResult,
	type OpenResult,
	REQUESTS,
	type Snapshot,
	type StartResult,
} from "../protocol";
import { createPanel } from "./render";
import { type ActionKind, type Busy, errorsAfter, toView } from "./view-model";

declare const orca: OrcaFrame;

const POLL_MS = 2_000;
const TICK_MS = 1_000;
/** Attaching starts Orca's helper, which can take a while on a busy Mac. */
const ACTION_TIMEOUT_MS = 90_000;

const root = document.getElementById("root");
const spoken = document.getElementById("spoken");
const show = root && spoken ? createPanel({ root, spoken }, (kind, target) => void act(kind, target)) : undefined;
let workspaceId: string | undefined;
let snapshot: Snapshot | undefined;
let busy: Busy | undefined;
let errors: Record<string, string> = {};
let latest = 0;
/** Which question the snapshot on show answers. */
let shown = 0;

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
	draw();
}

/** The request behind a button, and what names its device or start. */
const REQUEST_OF: Record<ActionKind, { name: string; field: "leaseId" | "platform" }> = {
	open: { name: REQUESTS.open, field: "leaseId" },
	show: { name: REQUESTS.open, field: "leaseId" },
	close: { name: REQUESTS.close, field: "leaseId" },
	stop: { name: REQUESTS.stop, field: "leaseId" },
	start: { name: REQUESTS.start, field: "platform" },
	cancel: { name: REQUESTS.cancel, field: "platform" },
	dismiss: { name: REQUESTS.dismiss, field: "platform" },
};

async function act(kind: ActionKind, target: string): Promise<void> {
	if (busy || snapshot?.kind !== "ready") return;
	const { name, field } = REQUEST_OF[kind];
	const input = { [field]: target, workspaceId: snapshot.workspaceId };
	busy = { kind, target };
	errors = {};
	draw();
	try {
		const result = await ask<OpenResult | CloseResult | StartResult>(name, input, ACTION_TIMEOUT_MS);
		if (!result.success) errors = { [target]: result.error.message };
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
	if (context?.workspaceId !== workspaceId) errors = {};
	workspaceId = context?.workspaceId;
	void refresh();
});
orca.plugin.on(CHANGED_EVENT, () => void refresh());
setInterval(() => void refresh(), POLL_MS);
setInterval(draw, TICK_MS);
draw();
