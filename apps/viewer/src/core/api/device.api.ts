import { invoke } from "@tauri-apps/api/core";
import type { ConditionFrame } from "./conditions.types.ts";

export type Scope = "view" | "drive";
export type Platform = "ios" | "android";
/** Who serves the device: `warden` itself, or `provider` (a kind this build does not carry). */
export type SessionKind = "provider" | "warden";

/**
 * What every window knows about its session, whatever the kind. A kind's own fields come on top
 * (see its module); secrets such as a token stay in Rust.
 */
export type ViewerInfo = {
	kind: SessionKind;
	deviceId: string;
	scope: Scope;
	title: string;
	platform: Platform;
	detached: boolean;
};

export class DeviceError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "DeviceError";
		this.code = code;
	}
}

function toDeviceError(e: unknown): DeviceError {
	if (typeof e === "object" && e !== null && "code" in e && "message" in e) {
		return new DeviceError(String(e.code), String(e.message));
	}
	return new DeviceError("UNKNOWN", String(e));
}

/** Invoke a Rust command; a rejection becomes a `DeviceError`. */
export async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
	try {
		return await invoke<T>(command, args);
	} catch (e) {
		throw toDeviceError(e);
	}
}

export const viewerInfo = () => call<ViewerInfo>("viewer_info");
export const viewerStreaming = () => call<void>("viewer_streaming");
export const fitWindow = (aspect: number, chromeHeight: number, padX: number) =>
	call<void>("fit_window", { aspect, chromeHeight, padX });

export type DeviceKey = "ENTER" | "BACKSPACE";
export type TouchPhase = "down" | "move" | "up";
export type TouchGesture = "tap" | "drag" | "long_press";
export type PinchGesture = "zoom_in" | "zoom_out";
export type Orientation = "portrait" | "landscape";
export type TouchPoint = { id: number; x: number; y: number };

/** One input frame (the live input vocabulary every kind's frame transport carries; condition frames ride it too). `id` is echoed in acks. */
export type InputFrame =
	| { type: "touch"; id?: string; phase: TouchPhase; x: number; y: number; durationMs?: number; gesture?: TouchGesture }
	| { type: "multiTouch"; id?: string; phase: TouchPhase; touches: TouchPoint[]; gesture?: PinchGesture }
	| { type: "goHome"; id?: string }
	| { type: "shake"; id?: string }
	| { type: "orientation"; id?: string; orientation: Orientation }
	| { type: "openUrl"; id?: string; url: string }
	| { type: "location"; id?: string; latitude: number; longitude: number }
	| { type: "input"; id?: string; text: string; clearFirst?: boolean; paste?: boolean }
	| { type: "key"; id?: string; key: DeviceKey }
	| { type: "screenshot"; id: string }
	| ConditionFrame;
