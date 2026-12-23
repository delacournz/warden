import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DeviceConditions } from "../../core/api/conditions.types.ts";
import type { ViewerInfo } from "../../core/api/device.api.ts";
import type { LiveInput } from "../interaction/device-actions.ts";
import type { StreamStatus } from "../stream/stream-session.ts";
import type { Answers } from "./answers.ts";
import { frameFor, pendingKeys, type ToolsIntent, withOverlay } from "./conditions.ts";
import {
	listenEffect,
	onIntent,
	onOpenChanged,
	onReady,
	sendState,
	type ToolsState,
	toggleTools,
} from "./tools-events.ts";

/** A frame the device never answers stops counting as pending after this long. */
const PENDING_MS = 10_000;

/**
 * How often an open panel re-reads the device. `warden ui` runs in other processes (the agent's), so the stream
 * can't push their changes; the panel asks instead, while it is open.
 */
const POLL_MS = 5_000;

export const VIEW_ONLY_REASON = "View-only session: conditions can't be changed here.";
export const REFUSED_REASON = "The warden running this device can't set conditions from the viewer. Update it there.";
export const NO_LIVE_REASON = "Waiting for live input.";

type Args = {
	info: ViewerInfo;
	live?: LiveInput;
	liveReady: boolean;
	status: StreamStatus;
	/** the stream availability reason (`actionAvailability`), null when live */
	unavailable: string | null;
	conditions: DeviceConditions | null;
	/** the device stream refused a condition frame: its warden predates them */
	refused: boolean;
	/** every `conditions` line as it arrives: each answer settles its frame, however many land before a render */
	answers: Answers | null;
	pinned: boolean;
	onError: (message: string) => void;
};

export type ToolsBridge = {
	open: boolean;
	toggle: () => void;
	/** areas the lease has changed (what release undoes), for the dock's badge */
	changed: number;
};

function disabledReason(a: Args): string | null {
	if (a.info.scope === "view") return VIEW_ONLY_REASON;
	if (a.refused) return REFUSED_REASON;
	if (a.unavailable) return a.unavailable;
	if (!a.liveReady) return NO_LIVE_REASON;
	return null;
}

/**
 * The device window's side of the Tools panel. It opens and closes the Tools window, turns the panel's intents into
 * condition frames on the live input channel, asks for the device's conditions when live input comes up and every
 * `POLL_MS` while the panel is open, and keeps the panel fed with `ToolsState` while it is open. Reads are not
 * tracked as pending. The device's answer is the only source of truth: each
 * frame's set is laid over it until that frame's answer (or `PENDING_MS`), then the device's line shows as is. Answers
 * settle from `answers`, line by line, never from the rendered `conditions` (which keeps only the last of a burst).
 */
export function useToolsBridge(args: Args): ToolsBridge {
	const [open, setOpen] = useState(false);
	const [pending, setPending] = useState<ReadonlyMap<string, ToolsIntent>>(new Map());
	const seq = useRef(0);
	const latest = useRef(args);
	latest.current = args;

	const settle = useCallback((id: string) => {
		setPending((prev) => {
			if (!prev.has(id)) return prev;
			const next = new Map(prev);
			next.delete(id);
			return next;
		});
	}, []);

	const send = useCallback(
		(intent: ToolsIntent) => {
			const { live, onError } = latest.current;
			if (!live) return;
			seq.current += 1;
			const id = `vt-${seq.current}`;
			const read = intent.kind === "query";
			if (!read) {
				setPending((prev) => new Map(prev).set(id, intent));
				setTimeout(() => settle(id), PENDING_MS);
			}
			live.send(frameFor(intent, id)).catch((e: unknown) => {
				settle(id);
				if (!read) onError(e instanceof Error ? e.message : String(e));
			});
		},
		[settle]
	);

	useEffect(() => listenEffect(() => onOpenChanged(setOpen)), []);

	useEffect(
		() =>
			listenEffect(() =>
				onIntent((intent) => {
					if (intent.kind !== "query" && disabledReason(latest.current)) return;
					if (intent.kind === "query" && latest.current.info.scope !== "drive") return;
					send(intent);
				})
			),
		[send]
	);

	const canQuery = args.liveReady && args.info.scope === "drive" && !args.refused;
	useEffect(() => {
		if (canQuery) send({ kind: "query" });
	}, [canQuery, send]);

	useEffect(() => {
		if (!open || !canQuery) return;
		send({ kind: "query" });
		const timer = setInterval(() => send({ kind: "query" }), POLL_MS);
		return () => clearInterval(timer);
	}, [open, canQuery, send]);

	const { answers } = args;
	useEffect(
		() =>
			answers?.subscribe((line) => {
				if (line.id) settle(line.id);
			}),
		[answers, settle]
	);

	const reason = disabledReason(args);
	const { info, status, conditions, pinned } = args;
	const state = useMemo((): ToolsState => {
		const inFlight = [...pending.values()];
		return {
			deviceId: info.deviceId,
			title: info.title,
			platform: info.platform,
			scope: info.scope,
			status,
			disabledReason: reason,
			conditions: conditions && withOverlay(conditions, inFlight),
			pending: pending.size,
			pendingKeys: pendingKeys(inFlight),
			pinned,
		};
	}, [info, status, reason, conditions, pending, pinned]);
	const stateRef = useRef(state);
	stateRef.current = state;

	useEffect(() => listenEffect(() => onReady(() => void sendState(stateRef.current).catch(() => undefined))), []);

	useEffect(() => {
		if (open) void sendState(state).catch(() => undefined);
	}, [open, state]);

	const toggle = useCallback(() => {
		toggleTools()
			.then(setOpen)
			.catch((e: unknown) => latest.current.onError(e instanceof Error ? e.message : String(e)));
	}, []);

	return { open, toggle, changed: args.conditions?.changed.length ?? 0 };
}
