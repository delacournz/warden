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

export const signal = (data: Outbound) => call<void>("warden_signal", { data });

/** Ask where to save `png` (raw body, name in a header) and write it. The path, or null when cancelled. */
export async function saveScreenshot(png: Uint8Array, name: string): Promise<string | null> {
	try {
		return await invoke<string | null>("warden_save_screenshot", png, { headers: { "x-name": name } });
	} catch (e) {
		const code = typeof e === "object" && e !== null && "code" in e ? String(e.code) : "UNKNOWN";
		const message = typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e);
		throw new DeviceError(code, message);
	}
}
