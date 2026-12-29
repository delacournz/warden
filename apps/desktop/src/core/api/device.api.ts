import type { InputFrame as DeviceInputFrame } from "@delacour/warden-embed/input-frame";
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

/** One input frame: the vocabulary shared with every other host (`warden-embed`), plus the frames only this viewer sends. */
export type InputFrame = DeviceInputFrame | { type: "screenshot"; id: string } | ConditionFrame;
