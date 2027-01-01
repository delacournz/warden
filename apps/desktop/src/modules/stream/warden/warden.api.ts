import { Channel, invoke } from "@tauri-apps/api/core";
import { call, DeviceError } from "../../../core/api/device.api.ts";
import type { Outbound } from "./signal.ts";

/** The `warden` kind's commands (`src-tauri/src/warden/commands.rs`). */

/** Every signalling line so far, then each new one, on `onLine`. Answers with the peer's ICE servers. */
export function subscribe(onLine: (line: unknown) => void): Promise<{ iceServers: RTCIceServer[] }> {
	const channel = new Channel<unknown>();
	channel.onmessage = onLine;
	return call<{ iceServers: RTCIceServer[] }>("warden_subscribe", { onSignal: channel });
}

/** Tell the CLI the close prompt's answer (`release` = shut the device down and end its lease), then close the window. */
export const closeWindow = (release: boolean) => call<void>("warden_close", { release });

export const signal = (data: Outbound) => call<void>("warden_signal", { data });

function toDeviceError(e: unknown): DeviceError {
	const code = typeof e === "object" && e !== null && "code" in e ? String(e.code) : "UNKNOWN";
	const message = typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e);
	return new DeviceError(code, message);
}

/** Ask where to save a screen recording (raw body, `.mp4` / `.webm` name in a header) and write it. */
export async function saveRecording(video: Uint8Array, name: string): Promise<string | null> {
	try {
		return await invoke<string | null>("warden_save_recording", video, { headers: { "x-name": name } });
	} catch (e) {
		throw toDeviceError(e);
	}
}

/** Ask where to save `png` (raw body, name in a header) and write it. The path, or null when cancelled. */
export async function saveScreenshot(png: Uint8Array, name: string): Promise<string | null> {
	try {
		return await invoke<string | null>("warden_save_screenshot", png, { headers: { "x-name": name } });
	} catch (e) {
		throw toDeviceError(e);
	}
}
