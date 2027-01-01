export type Platform = "ios" | "android";
export type DeviceKey = "ENTER" | "BACKSPACE";
export type TouchPhase = "down" | "move" | "up";
export type TouchGesture = "tap" | "drag" | "long_press";
export type PinchGesture = "zoom_in" | "zoom_out";
export type Orientation = "portrait" | "landscape";
export type FingerTouch = { id: number; x: number; y: number };

/**
 * One input frame: what a viewer sends for a touch, key or device button, in device points. The desktop viewer sends
 * the same ones over its data channel; `apps/cli/src/stream/input.ts` applies them. `id` is echoed in acks.
 */
export type InputFrame =
	| { type: "touch"; id?: string; phase: TouchPhase; x: number; y: number; durationMs?: number; gesture?: TouchGesture }
	| { type: "multiTouch"; id?: string; phase: TouchPhase; touches: FingerTouch[]; gesture?: PinchGesture }
	| { type: "goHome"; id?: string }
	| { type: "shake"; id?: string }
	| { type: "orientation"; id?: string; orientation: Orientation }
	| { type: "openUrl"; id?: string; url: string }
	| { type: "location"; id?: string; latitude: number; longitude: number }
	| { type: "input"; id?: string; text: string; clearFirst?: boolean; paste?: boolean }
	| { type: "key"; id?: string; key: DeviceKey };
