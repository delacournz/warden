import type { DriverResult, HardwareButton, Platform, ScreenInfo } from "@delacour/warden-e2e/driver/driver.types";
import {
	applyTouchOps,
	type LiveTouch,
	type TouchOp,
	type TouchPointer,
	type TouchScreen,
	viewerFrameToTouch,
} from "@delacour/warden-e2e/driver/live-touch";

/**
 * How the viewer's frames (device points, portrait as the stream shows it) map onto the driver: iOS drivers take
 * points (`scale` 1); Android takes pixels, so its `wm size` pixels are turned back into points by the density.
 * Rotation stays 0: the stream is the framebuffer the driver sees.
 */
export function touchScreenOf(platform: Platform, screen: Pick<ScreenInfo, "width" | "height" | "scale">): TouchScreen {
	if (platform === "ios") return { width: screen.width, height: screen.height, scale: 1, rotation: 0 };
	const scale = screen.scale > 0 ? screen.scale : 1;
	return { width: screen.width / scale, height: screen.height / scale, scale, rotation: 0 };
}

export type LiveInput = {
	/** one data channel message (a viewer input frame as JSON) */
	apply(data: string): Promise<void>;
	/** lift any finger still down */
	end(): Promise<void>;
};

function frameOf(data: string): unknown {
	try {
		return JSON.parse(data);
	} catch {
		return undefined;
	}
}

/**
 * The ops to send: moves ride `input-moves` (unordered) and can beat their finger's down on `input`, so a move or up
 * for a pointer that is not down is dropped.
 */
function dueOps(ops: readonly TouchOp[], held: ReadonlySet<TouchPointer>): TouchOp[] {
	return ops.filter((op) => op.op === "cancel" || op.op === "down" || held.has(op.pointer));
}

/** `held` after `op` was sent. */
function track(held: Set<TouchPointer>, op: TouchOp): void {
	if (op.op === "cancel") held.clear();
	else if (op.op === "down") held.add(op.pointer);
	else if (op.op === "up") held.delete(op.pointer);
}

/**
 * The viewer's input frames on the leased device: `touch` / `multiTouch` → live touch (`LiveTouch`), `goHome` →
 * `pressButton("home")`, `openUrl` → `openUrl(url)`. Anything else, and malformed frames, are logged by type only
 * (a frame may carry typed text) and dropped. A driver without live touch drops touches (logged once).
 */
type InputDeps = {
	/** the device's `pressButton` and `app.openUrl` */
	driver: { pressButton(button: HardwareButton): DriverResult<void>; openUrl(url: string): DriverResult<void> };
	live: LiveTouch | undefined;
	screen: TouchScreen;
	log: (line: string) => void;
};

/** A non-touch frame: `goHome` and `openUrl` are driver calls, anything else is dropped (logged by type). */
async function applyOther(deps: InputDeps, type: string, frame: unknown): Promise<void> {
	const { driver, log } = deps;
	if (type === "goHome") {
		const pressed = await driver.pressButton("home");
		if (!pressed.success) log(`input: home ${pressed.error.code} ${pressed.error.message}`);
		return;
	}
	const url = typeof frame === "object" && frame !== null ? Reflect.get(frame, "url") : undefined;
	if (type === "openUrl" && typeof url === "string") {
		const opened = await driver.openUrl(url);
		if (!opened.success) log(`input: openUrl ${opened.error.code} ${opened.error.message}`);
		return;
	}
	log(`input: ${type} frames are not handled here; dropped`);
}

/**
 * The viewer's input frames on the leased device: `touch` / `multiTouch` → live touch (`LiveTouch`), `goHome` →
 * `pressButton("home")`, `openUrl` → `app.openUrl(url)`. Anything else, and malformed frames, are logged by type only
 * (a frame may carry typed text) and dropped. A driver without live touch drops touches (logged once).
 */
export function liveInput(deps: InputDeps): LiveInput {
	const { live, screen, log } = deps;
	/** pointers down on the device, as far as this side knows */
	const held = new Set<TouchPointer>();
	let warnedNoTouch = false;
	const applyTouch = async (ops: readonly TouchOp[]) => {
		if (live === undefined) {
			if (!warnedNoTouch) log("input: this device's driver has no live touch; touches are dropped");
			warnedNoTouch = true;
			return;
		}
		const due = dueOps(ops, held);
		const sent = await applyTouchOps(live, due);
		for (const op of due) track(held, op);
		if (!sent.success) log(`input: ${sent.error.code} ${sent.error.message}`);
	};
	return {
		async apply(data) {
			const frame = frameOf(data);
			const touch = viewerFrameToTouch(frame, screen);
			if (touch.kind === "invalid") log(`input: dropped a frame (${touch.reason})`);
			else if (touch.kind === "touch") await applyTouch(touch.ops);
			else await applyOther(deps, touch.type, frame);
		},
		async end() {
			if (held.size === 0 || live === undefined) return;
			held.clear();
			await live.touchCancel();
		},
	};
}
