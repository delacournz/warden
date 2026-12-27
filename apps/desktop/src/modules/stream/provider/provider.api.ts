import type { DeviceKey } from "@delacour/warden-embed/input-frame";
import { Channel } from "@tauri-apps/api/core";
import { call, type InputFrame, type ViewerInfo } from "../../../core/api/device.api.ts";

/** A provider session's info: the core fields plus token expiry and whether a billing URL exists. */
export type ProviderViewerInfo = ViewerInfo & {
	kind: "provider";
	expiresAt: string;
	expired: boolean;
	hasBillingUrl: boolean;
};

export function isProviderInfo(info: ViewerInfo): info is ProviderViewerInfo {
	return info.kind === "provider";
}

/** Exit the window; attached, `release` tells the CLI to stop the device and end the lease. */
export const closeViewer = (release: boolean) => call<void>("close_viewer", { release });

export const whepOffer = (sdp: string) => call<{ sdp: string }>("whep_offer", { sdp });
export const whepClose = () => call<void>("whep_close");
export const nativeStreamStart = (channel: Channel<string>) => call<void>("native_stream_start", { channel });
/** Answer the webview's recvonly offer for the loopback re-publish of the native stream. */
export const localStreamAnswer = (offer: string) => call<{ sdp: string }>("local_stream_answer", { offer });
export const nativeStreamStop = () => call<void>("native_stream_stop");

export const tap = (x: number, y: number) => call<void>("tap", { x, y });
export type SwipeDirection = "up" | "down" | "left" | "right";
export type PinchScale = "zoom_in" | "zoom_out";
/** The size input coordinates are in; `units` says whether they are points or pixels. */
export type DeviceScreen = { width: number; height: number; units: "points" | "pixels" };

export const doubleTap = (x: number, y: number) => call<void>("double_tap", { x, y });
export const longPress = (x: number, y: number, durationMs?: number) => call<void>("long_press", { x, y, durationMs });
export const swipe = (args: { x: number; y: number; direction: SwipeDirection; durationMs?: number }) =>
	call<void>("swipe", args);
export const drag = (args: { fromX: number; fromY: number; toX: number; toY: number; durationMs?: number }) =>
	call<void>("drag", args);
export const pinch = (x: number, y: number, scale: PinchScale) => call<void>("pinch", { x, y, scale });
export const key = (key: DeviceKey) => call<void>("key", { key });
export const goHome = () => call<void>("go_home");
export const shake = () => call<void>("shake");
export const setLocation = (latitude: number, longitude: number) => call<void>("set_location", { latitude, longitude });
export const deviceScreen = () => call<DeviceScreen>("device_screen");
export const input = (text: string, clearFirst?: boolean) => call<void>("input", { text, clearFirst });
export const openUrl = (url: string) => call<void>("open_url", { url });
export const openBilling = () => call<void>("open_billing");
export const screenshot = () => call<string | null>("screenshot");

/** One STUN/TURN server from the stream endpoint's `iceServers`. Empty when the API sends none. */
export type IceServer = { urls: string[]; username?: string; credential?: string };
export const streamIceServers = () => call<IceServer[]>("stream_ice_servers");

/** A server frame; `closed` is also sent by Rust when the socket drops. */
export type InputEvent =
	| { type: "ready" }
	| { type: "ack"; id: string; status: "received" | "done" }
	| { type: "error"; code: string; message: string; id?: string }
	| { type: "closed"; reason: string };

/** Open this window's input socket (drive scope). Events arrive on `onEvent` until `closed`. */
export const inputConnect = (onEvent: (event: InputEvent) => void) => {
	const channel = new Channel<InputEvent>();
	channel.onmessage = onEvent;
	return call<void>("input_connect", { channel });
};
export const inputSend = (frame: InputFrame) => call<void>("input_send", { frame });
export const inputClose = () => call<void>("input_close");
