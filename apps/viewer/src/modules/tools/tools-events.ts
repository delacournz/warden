import { emitTo, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { DeviceConditions } from "../../core/api/conditions.types.ts";
import { call, type Platform, type Scope } from "../../core/api/device.api.ts";
import type { StreamStatus } from "../stream/stream-session.ts";
import type { ToolsIntent } from "./conditions.ts";

/**
 * The device window (`dev-<id>`) owns the stream, so it is the hub: the Tools window (`tools-<id>`) renders the
 * `ToolsState` it is sent and sends back `ToolsIntent`s, which the hub turns into frames. Events are addressed by
 * window label, and each listener listens on its own window only.
 */

export type ToolsState = {
	deviceId: string;
	title: string;
	platform: Platform;
	scope: Scope;
	status: StreamStatus;
	/** why the panel can't change anything right now; null when it can */
	disabledReason: string | null;
	/** the device's last `conditions` line with the in-flight sets laid over it; null until the first line */
	conditions: DeviceConditions | null;
	/** changes still waiting for their answer */
	pending: number;
	/** what those frames touch (`pendingKeys`), for each tile's pending state */
	pendingKeys: string[];
	pinned: boolean;
};

const STATE = "tools:state";
const INTENT = "tools:intent";
const READY = "tools:ready";
const OPEN_CHANGED = "tools:open-changed";
const DOCKED = "tools:docked";

export const devLabel = (deviceId: string) => `dev-${deviceId}`;
export const toolsLabel = (deviceId: string) => `tools-${deviceId}`;

/** The device id when this webview is a Tools window (Rust names them `tools-<deviceId>`), else null. */
export function toolsDeviceId(): string | null {
	let label: string;
	try {
		label = getCurrentWebviewWindow().label;
	} catch {
		return null;
	}
	return label.startsWith("tools-") ? label.slice("tools-".length) : null;
}

export const sendState = (state: ToolsState) => emitTo(toolsLabel(state.deviceId), STATE, state);
export const sendIntent = (deviceId: string, intent: ToolsIntent) => emitTo(devLabel(deviceId), INTENT, intent);
export const sendReady = (deviceId: string) => emitTo(devLabel(deviceId), READY, null);

function on<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn> {
	return getCurrentWebviewWindow().listen<T>(event, (e) => handler(e.payload));
}

export const onState = (handler: (state: ToolsState) => void) => on<ToolsState>(STATE, handler);
export const onIntent = (handler: (intent: ToolsIntent) => void) => on<ToolsIntent>(INTENT, handler);
export const onReady = (handler: () => void) => on<null>(READY, () => handler());
export const onOpenChanged = (handler: (open: boolean) => void) =>
	on<{ open: boolean }>(OPEN_CHANGED, (p) => handler(p.open));
/** Rust, to a Tools window: docked beside its device window (true) or torn off (false). Opens docked. */
export const onDocked = (handler: (docked: boolean) => void) =>
	on<{ docked: boolean }>(DOCKED, (p) => handler(p.docked));

/** Open, close (`open`) or flip (no argument) this device window's Tools window; answers whether it is open. */
export const toggleTools = (open?: boolean) => call<boolean>("tools_toggle", open === undefined ? {} : { open });

/** Size the Tools window to its content (Rust clamps it to the monitor and keeps the top edge). */
/** Fit the Tools window to `height`; answers the height it set (less when capped by the monitor). */
export const fitTools = (height: number) => call<number>("tools_fit", { height });

/** Subscribe in an effect: resolves the async unlisten and drops a late one after cleanup. */
export function listenEffect(subscribe: () => Promise<UnlistenFn>): () => void {
	let unlisten: UnlistenFn | null = null;
	let gone = false;
	subscribe()
		.then((fn) => {
			if (gone) fn();
			else unlisten = fn;
		})
		.catch(() => undefined);
	return () => {
		gone = true;
		unlisten?.();
	};
}
