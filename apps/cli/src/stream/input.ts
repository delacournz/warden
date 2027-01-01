import type {
	DriverResult,
	HardwareButton,
	KeyName,
	Orientation,
	Platform,
	ScreenInfo,
} from "@delacour/warden-e2e/driver/driver.types";
import {
	applyTouchOps,
	type LiveTouch,
	type TouchOp,
	type TouchPointer,
	type TouchScreen,
	viewerFrameToTouch,
} from "@delacour/warden-e2e/driver/live-touch";
import { isConditionFrameType, parseConditionFrame, type ViewerConditions } from "./conditions";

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

/** The driver calls a viewer frame can become. */
export type InputDriver = {
	pressButton(button: HardwareButton): DriverResult<void>;
	openUrl(url: string): DriverResult<void>;
	typeText(text: string): DriverResult<void>;
	key(key: KeyName): DriverResult<void>;
	location(op: { kind: "point"; lat: number; lon: number }): DriverResult<void>;
	orientation(set: Orientation): DriverResult<unknown>;
};

/** One `{"t":"screenshot"}` reply line (`__device-stream` writes it to stdout, which reaches the viewer). */
export type ScreenshotLine =
	| { t: "screenshot"; id: string; seq: number; last: boolean; data: string }
	| { t: "screenshot"; id: string; error: string };

/**
 * Base64 characters per screenshot line. The viewer relays each stdin line to its window inside a 64 KiB frame, so a
 * native-size PNG (a few MB) goes as many lines.
 */
export const SCREENSHOT_CHUNK = 32 * 1024;

/** A PNG as `screenshot` lines: base64 split into `chunk`-character pieces, numbered from 0, the last one marked. */
export function screenshotLines(id: string, png: Uint8Array, chunk = SCREENSHOT_CHUNK): ScreenshotLine[] {
	const data = Buffer.from(png).toString("base64");
	const count = Math.max(1, Math.ceil(data.length / chunk));
	return Array.from({ length: count }, (_, seq) => ({
		t: "screenshot" as const,
		id,
		seq,
		last: seq === count - 1,
		data: data.slice(seq * chunk, (seq + 1) * chunk),
	}));
}

const WATCH_ONLY = "watch only (warden view --watch)";

/** A viewer-chosen request id: short and plain, since it is echoed on every reply line. */
const SCREENSHOT_ID = /^[A-Za-z0-9_-]{1,64}$/;

type InputDeps = {
	driver: InputDriver;
	/**
	 * The device's screen at native resolution, as PNG bytes, for a `{"type":"screenshot","id"}` frame. Without it
	 * the frame is refused.
	 */
	screenshot?: () => DriverResult<Uint8Array>;
	/** where `screenshot` replies go (`__device-stream` writes each as a stdout line) */
	reply?: (line: ScreenshotLine) => void;
	live: LiveTouch | undefined;
	screen: TouchScreen;
	/** `screen` as it is turned now, where it can turn: asked at a press, then kept until the last finger is up. */
	turned?: () => TouchScreen;
	log: (line: string) => void;
	/**
	 * A frame that was not applied, back to the viewer (`__device-stream` writes an `input-error` line). `message`
	 * never holds the frame's text.
	 */
	refuse?: (type: string, message: string) => void;
	/**
	 * The viewer's Tools panel (`condition` / `conditionsQuery` / `conditionsReset`): each is answered by one
	 * `conditions` line, never an `input-error` (but for a frame with no id to answer to).
	 */
	conditions?: ViewerConditions;
	/** `warden view --watch`: every frame is refused (moves quietly) */
	watch?: boolean;
	/** what a watch refusal says (default: names `warden view --watch`) */
	watchReason?: string;
};

/** The viewer's keys (`DeviceKey`) as driver keys. */
const KEYS: Readonly<Record<string, KeyName>> = { ENTER: "Enter", BACKSPACE: "Backspace" };
/** The viewer's two orientations as the driver's. */
const ORIENTATIONS: Readonly<Record<string, Orientation>> = { portrait: "portrait", landscape: "landscapeLeft" };

const field = (frame: unknown, key: string): unknown =>
	typeof frame === "object" && frame !== null ? Reflect.get(frame, key) : undefined;

type Call = { run: () => DriverResult<unknown> } | { refused: string };

/** The driver call a non-touch frame means, or why it can't be one. */
function callFor(driver: InputDriver, type: string, frame: unknown): Call {
	switch (type) {
		case "goHome":
			return { run: () => driver.pressButton("home") };
		case "shake":
			return { run: () => driver.pressButton("shake") };
		case "openUrl": {
			const url = field(frame, "url");
			return typeof url === "string" ? { run: () => driver.openUrl(url) } : { refused: "openUrl needs a url" };
		}
		case "key": {
			const key = KEYS[String(field(frame, "key"))];
			return key ? { run: () => driver.key(key) } : { refused: "only ENTER and BACKSPACE keys are supported" };
		}
		case "input": {
			const text = field(frame, "text");
			if (typeof text !== "string") return { refused: "input needs text" };
			if (field(frame, "clearFirst") === true) return { refused: "clearing a field first is not supported here" };
			return { run: () => driver.typeText(text) };
		}
		case "location": {
			const lat = field(frame, "latitude");
			const lon = field(frame, "longitude");
			return typeof lat === "number" && typeof lon === "number"
				? { run: () => driver.location({ kind: "point", lat, lon }) }
				: { refused: "location needs latitude and longitude" };
		}
		case "orientation": {
			const set = ORIENTATIONS[String(field(frame, "orientation"))];
			return set ? { run: () => driver.orientation(set) } : { refused: "orientation is portrait or landscape" };
		}
		default:
			return { refused: `${type} is not an input this device takes` };
	}
}

/**
 * The viewer's input frames on the leased device: `touch` / `multiTouch` → live touch (`LiveTouch`); `goHome`,
 * `shake`, `openUrl`, `key`, `input`, `location` and `orientation` → driver calls (`callFor`); `condition*` → the
 * Tools panel (`conditions.ts`); `screenshot` (also in watch mode: it changes nothing) → the native-resolution PNG back
 * as `screenshot` lines, or one with `error`. A frame that can't be
 * applied (unknown, malformed, unsupported, or the driver failed) goes to `refuse` by type, never with its text, and is
 * logged the same way. A driver without live touch refuses touches (once). `watch` refuses everything.
 */
export function liveInput(deps: InputDeps): LiveInput {
	const { live, log } = deps;
	const watchOnly = deps.watchReason ?? WATCH_ONLY;
	const refuse = (type: string, message: string) => {
		log(`input: ${type} not applied: ${message}`);
		deps.refuse?.(type, message);
	};
	/** pointers down on the device, as far as this side knows */
	const held = new Set<TouchPointer>();
	let current: TouchScreen | undefined;
	const screenNow = (): TouchScreen => {
		if (current === undefined || held.size === 0) current = deps.turned?.() ?? deps.screen;
		return current;
	};
	let warnedNoTouch = false;
	const applyTouch = async (ops: readonly TouchOp[]) => {
		if (live === undefined) {
			if (!warnedNoTouch) refuse("touch", "this device's driver has no live touch");
			warnedNoTouch = true;
			return;
		}
		for (const op of dueOps(ops, held)) {
			const sent = await applyTouchOps(live, [op]);
			// a refused down is not ours to move or lift: another viewer may be holding that finger
			if (sent.success || op.op !== "down") track(held, op);
			if (!sent.success) return refuse("touch", `${sent.error.code} ${sent.error.message}`);
		}
	};
	const applyScreenshot = async (frame: unknown) => {
		const id = field(frame, "id");
		if (typeof id !== "string" || !SCREENSHOT_ID.test(id)) return refuse("screenshot", "screenshot needs a plain id");
		if (deps.screenshot === undefined || deps.reply === undefined) {
			return deps.reply?.({ t: "screenshot", id, error: "this device can't take a screenshot here" });
		}
		const shot = await deps.screenshot();
		if (!shot.success) {
			log(`input: screenshot failed: ${shot.error.message}`);
			return deps.reply({ t: "screenshot", id, error: shot.error.message });
		}
		for (const line of screenshotLines(id, shot.data)) deps.reply(line);
	};
	/**
	 * Condition frames (the Tools panel, its 5 s poll included) are checked at once, then answered on their own chain:
	 * each answer reads the device (a subprocess) and a set can take seconds, so touch and keys never queue behind one,
	 * while condition frames stay in order among themselves (they read and write the lease's records). A frame without
	 * an id has nothing to answer to and is refused straight away.
	 */
	let conditionChain: Promise<void> = Promise.resolve();
	const applyConditions = (type: string, frame: unknown) => {
		const handler = deps.conditions;
		if (handler === undefined) return refuse(type, "conditions are not available on this device");
		const parsed = parseConditionFrame(type, frame);
		if (!parsed.success && parsed.error.id === undefined) return refuse(type, parsed.error.message);
		const answer = async () => {
			if (parsed.success) return handler.run(parsed.data);
			const { id, message } = parsed.error;
			log(`input: ${type} not applied: ${message}`);
			if (id !== undefined) await handler.reject(id, message);
		};
		conditionChain = conditionChain
			.then(answer)
			.catch((error: unknown) => log(`input: ${type} threw: ${error instanceof Error ? error.message : "unknown"}`));
	};
	const applyOther = async (type: string, frame: unknown) => {
		if (isConditionFrameType(type)) return applyConditions(type, frame);
		const call = callFor(deps.driver, type, frame);
		if ("refused" in call) return refuse(type, call.refused);
		const done = await call.run();
		if (!done.success) refuse(type, done.error.message);
	};
	/**
	 * A non-touch frame: a screenshot always (it changes nothing), the rest unless watching. The screenshot runs off
	 * the caller's ordered input chain: a capture can take seconds, and touch and keys must not queue behind it.
	 */
	const applyFrame = async (type: string, frame: unknown) => {
		if (type === "screenshot") {
			void applyScreenshot(frame).catch((error: unknown) => log(`input: screenshot threw: ${String(error)}`));
			return;
		}
		if (deps.watch) return refuse(type, watchOnly);
		return applyOther(type, frame);
	};
	return {
		async apply(data) {
			const frame = frameOf(data);
			const touch = viewerFrameToTouch(frame, screenNow());
			if (touch.kind === "invalid") return refuse("invalid", touch.reason);
			if (touch.kind === "other") return applyFrame(touch.type, frame);
			if (!deps.watch) return applyTouch(touch.ops);
			if (!touch.ops.every((op) => op.op === "move")) refuse("touch", watchOnly);
		},
		async end() {
			if (held.size === 0 || live === undefined) return;
			held.clear();
			await live.touchCancel();
		},
	};
}
