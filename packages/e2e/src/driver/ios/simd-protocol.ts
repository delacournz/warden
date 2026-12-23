import { z } from "zod";
import { bridgeStallSchema } from "../bridge-stall";
import type { DriverError, DriverErrorCode, Rect, Role, ScreenInfo } from "../driver.types";
import { driverError } from "../errors";

/**
 * Wire format of `warden-simd` (plan WDN-E2E, "warden-simd protocol (v1)"): newline-delimited JSON,
 * one object per line. Requests `{id, op, …params, timeoutMs?}`; responses `{id, ok:true, data}` /
 * `{id, ok:false, error}` (possibly out of order); events `{event:"ready"|"log"|"fatal", …}`.
 */

export const protocolVersion = 1;

const rectSchema: z.ZodType<Rect> = z.object({
	x: z.number(),
	y: z.number(),
	width: z.number(),
	height: z.number(),
});

export const screenInfoSchema: z.ZodType<ScreenInfo> = z.object({
	width: z.number(),
	height: z.number(),
	scale: z.number(),
	rotation: z.number().optional(),
});

const ROLES = [
	"button",
	"text",
	"textfield",
	"securefield",
	"searchfield",
	"image",
	"switch",
	"checkbox",
	"slider",
	"link",
	"cell",
	"list",
	"scrollview",
	"tab",
	"tabbar",
	"alert",
	"sheet",
	"keyboard",
	"navbar",
	"toolbar",
	"window",
	"application",
	"other",
] as const satisfies readonly Role[];

const pointSchema = z.object({ x: z.number(), y: z.number() });

/**
 * One AX node as the helper sends it. `id`, `normFrame`, `depth`, `traits`, `enabled` and `children`
 * may be omitted (the TS driver fills them in `normalize.ts`) and any optional field may arrive as
 * `null` (unknown); everything else is the `Element` shape.
 */
export type WireElement = {
	id?: string | null;
	role: Role;
	rawType: string;
	label?: string | null;
	identifier?: string | null;
	value?: string | null;
	text?: string | null;
	placeholder?: string | null;
	frame: Rect;
	normFrame?: Rect | null;
	traits?: string[] | null;
	enabled?: boolean | null;
	focused?: boolean | null;
	hidden?: boolean | null;
	selected?: boolean | null;
	checked?: boolean | null;
	hittable?: boolean | null;
	tapPoint?: { x: number; y: number } | null;
	pid?: number | null;
	depth?: number | null;
	children?: WireElement[] | null;
};

export const wireElementSchema: z.ZodType<WireElement> = z.lazy(() =>
	z.object({
		id: z.string().nullish(),
		role: z.enum(ROLES),
		rawType: z.string(),
		label: z.string().nullish(),
		identifier: z.string().nullish(),
		value: z.string().nullish(),
		text: z.string().nullish(),
		placeholder: z.string().nullish(),
		frame: rectSchema,
		normFrame: rectSchema.nullish(),
		traits: z.array(z.string()).nullish(),
		enabled: z.boolean().nullish(),
		focused: z.boolean().nullish(),
		hidden: z.boolean().nullish(),
		selected: z.boolean().nullish(),
		checked: z.boolean().nullish(),
		hittable: z.boolean().nullish(),
		tapPoint: pointSchema.nullish(),
		pid: z.number().nullish(),
		depth: z.number().nullish(),
		children: z.array(wireElementSchema).nullish(),
	})
);

const ROLE_SET: ReadonlySet<string> = new Set(ROLES);

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag => typeof value === "object" && value !== null && !Array.isArray(value);
const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isNullish = (value: unknown): value is null | undefined => value === null || value === undefined;

function isRect(value: unknown): value is Rect {
	return isBag(value) && isNum(value.x) && isNum(value.y) && isNum(value.width) && isNum(value.height);
}

const OPTIONAL_STRINGS = ["id", "label", "identifier", "value", "text", "placeholder"] as const;
const OPTIONAL_FLAGS = ["enabled", "focused", "hidden", "selected", "checked", "hittable"] as const;

const isString = (value: unknown): value is string => typeof value === "string";
const isBool = (value: unknown): value is boolean => typeof value === "boolean";
const isPoint = (value: unknown): boolean => isBag(value) && isNum(value.x) && isNum(value.y);
const isStringArray = (value: unknown): boolean => Array.isArray(value) && value.every(isString);

/** Absent / null, or satisfying `check`. */
const orNullish = (value: unknown, check: (value: unknown) => boolean): boolean => isNullish(value) || check(value);

/** The optional, nullable fields of a node: right type or absent / null. */
function hasValidOptionals(node: Bag): boolean {
	return (
		OPTIONAL_STRINGS.every((key) => orNullish(node[key], isString)) &&
		OPTIONAL_FLAGS.every((key) => orNullish(node[key], isBool)) &&
		orNullish(node.normFrame, isRect) &&
		orNullish(node.traits, isStringArray) &&
		orNullish(node.tapPoint, isPoint) &&
		orNullish(node.pid, isNum) &&
		orNullish(node.depth, isNum)
	);
}

/**
 * Structural check of one wire node and its subtree, equivalent to {@link wireElementSchema} (a test compares
 * them) but cheaper: about 0.05 ms warm for a 35-node tree against 0.25 ms, and about 0.7 ms on the first call of
 * a process against 2 ms (measured after the ready event had warmed zod). Unknown keys are accepted (a newer
 * helper may add fields); `normalize.ts` reads only the known ones.
 */
export function isWireElement(value: unknown): value is WireElement {
	if (!isBag(value)) return false;
	if (!isString(value.role) || !ROLE_SET.has(value.role)) return false;
	if (!isString(value.rawType) || !isRect(value.frame) || !hasValidOptionals(value)) return false;
	const { children } = value;
	if (isNullish(children)) return true;
	return Array.isArray(children) && children.every(isWireElement);
}

/** Why `value` is not a wire element, from the zod schema (only computed once a check has already failed). */
function wireElementProblem(value: unknown): string {
	const parsed = wireElementSchema.safeParse(value);
	if (parsed.success) return "invalid element";
	const issue = parsed.error.issues[0];
	return issue ? `${issue.path.join(".") || "(element)"}: ${issue.message}` : "invalid element";
}

// ---------- events ----------

export const wireErrorSchema = z.object({
	code: z.string(),
	message: z.string(),
	retryable: z.boolean().optional(),
	detail: z.unknown().optional(),
});
export type WireError = z.infer<typeof wireErrorSchema>;

export const readyEventSchema = z.object({
	event: z.literal("ready"),
	protocol: z.number(),
	version: z.string(),
	udid: z.string(),
	hid: z.object({ transport: z.string() }),
	ax: z.object({ default: z.string(), bridge: z.string() }),
	screen: screenInfoSchema,
});
export type ReadyEvent = z.infer<typeof readyEventSchema>;

export const logEventSchema = z.object({
	event: z.literal("log"),
	level: z.enum(["debug", "info", "warn", "error"]),
	message: z.string(),
	op: z.string().optional(),
	id: z.string().optional(),
});
export type LogEvent = z.infer<typeof logEventSchema>;

export const fatalEventSchema = z.object({ event: z.literal("fatal"), error: wireErrorSchema });
export type FatalEvent = z.infer<typeof fatalEventSchema>;

export const eventSchema = z.discriminatedUnion("event", [readyEventSchema, logEventSchema, fatalEventSchema]);
export type SimdEvent = z.infer<typeof eventSchema>;

// ---------- responses ----------

export const responseSchema = z.discriminatedUnion("ok", [
	z.object({ id: z.string(), ok: z.literal(true), data: z.unknown().optional() }),
	z.object({ id: z.string(), ok: z.literal(false), error: wireErrorSchema }),
]);
export type SimdResponse = z.infer<typeof responseSchema>;

/** Any line the helper may send. Events carry `event`, responses carry `ok`. */
export type SimdMessage = { kind: "event"; event: SimdEvent } | { kind: "response"; response: SimdResponse };

export type ParsedLine = { success: true; message: SimdMessage } | { success: false; reason: string };

export function parseLine(line: string): ParsedLine {
	let json: unknown;
	try {
		json = JSON.parse(line);
	} catch {
		return { success: false, reason: "not JSON" };
	}
	if (typeof json === "object" && json !== null && "event" in json) {
		const event = eventSchema.safeParse(json);
		return event.success
			? { success: true, message: { kind: "event", event: event.data } }
			: { success: false, reason: `bad event: ${event.error.message}` };
	}
	const response = responseSchema.safeParse(json);
	return response.success
		? { success: true, message: { kind: "response", response: response.data } }
		: { success: false, reason: `bad response: ${response.error.message}` };
}

// ---------- per-op data ----------

export const healthDataSchema = z.looseObject({
	version: z.string(),
	udid: z.string(),
	hid: z.object({ transport: z.string() }),
	ax: z.object({
		default: z.string(),
		/** `degraded`: the guest is present but the last read through it failed (see `lastError`) */
		bridge: z.enum(["available", "degraded", "missing", "failed"]),
		error: z.string().optional(),
		lastError: z.object({ message: z.string(), agoMs: z.number() }).optional(),
	}),
	screen: screenInfoSchema,
	/** present when the helper serves a socket */
	socket: z.object({ path: z.string(), clients: z.number() }).optional(),
	idb: z.string().optional(),
	/** the host's Xcode (`DEVELOPER_DIR` / xcode-select) */
	xcode: z.string().optional(),
	/** what the helper was built with (its `manifest.json`) */
	builtWith: z.object({ xcode: z.string().optional(), idb: z.string().optional() }).optional(),
	coreSimulatorVersion: z.string().nullish(),
	/** set while reads go by pid because the frontmost lookup failed */
	frontmost: z.object({ unresolvedAgoMs: z.number(), method: z.string() }).optional(),
	/** stalled AX guests this helper recycled; absent until one was */
	bridgeRecycles: z.object({ count: z.number(), exhausted: z.boolean() }).optional(),
	/** the wedged-accessibility-service check (`axWedge` op); absent from a helper that predates it */
	axWedge: z.lazy(() => axWedgeDataSchema).optional(),
	state: z.string().optional(),
	uptimeMs: z.number().optional(),
});
export type HealthData = z.infer<typeof healthDataSchema>;

export const snapshotDataSchema = z.looseObject({
	backend: z.enum(["axbridge", "ax", "uiautomator"]),
	screen: screenInfoSchema,
	modal: z.object({ pid: z.number().optional(), description: z.string().optional() }).nullish(),
	truncated: z.boolean(),
	elements: z.array(z.custom<WireElement>(isWireElement, { error: (issue) => wireElementProblem(issue.input) })),
	ms: z.number(),
	/** set when the helper answered from another backend than asked for (axbridge → ax) */
	fallback: z
		.object({
			from: z.string(),
			to: z.string(),
			reason: z.string(),
			/** what the bridge failure looked like (a helper built before it sends none) */
			stall: bridgeStallSchema.optional(),
		})
		.optional(),
	/** set when the frontmost app could not be resolved and the helper read this pid instead */
	target: z.object({ pid: z.number(), source: z.string() }).optional(),
	readMs: z.number().optional(),
	nodes: z.number().optional(),
});
export type SnapshotData = z.infer<typeof snapshotDataSchema>;

export const elementAtPointDataSchema = wireElementSchema.nullable();

/** `path` when the helper wrote the PNG itself, else `png` as base64. */
export const screenshotDataSchema = z.looseObject({
	path: z.string().optional(),
	png: z.string().optional(),
	width: z.number().optional(),
	height: z.number().optional(),
});
export type ScreenshotData = z.infer<typeof screenshotDataSchema>;

/**
 * `via`: `stream` (the guest reported run-loop idle) or `snapshot` (the stream was stuck: two identical reads); a
 * value this client does not know reads as absent. `reason: "frontmost_mismatch"`: `bundleId` was asked for and never
 * became the frontmost app before the deadline, and `frontmostPid` is what was frontmost instead.
 */
export const settleDataSchema = z.looseObject({
	quiet: z.boolean(),
	waitedMs: z.number(),
	via: z.enum(["stream", "snapshot"]).optional().catch(undefined),
	reason: z.string().optional(),
	frontmostPid: z.number().optional(),
});
export type SettleData = z.infer<typeof settleDataSchema>;

/**
 * `rebind` params: the helper (not the launch) waits until the quiescence stream reports on `bundleId`'s own process.
 * `bound: false` is an answer, not an error: `reason` is `no_process` (the app never appeared), `timeout` (the stream
 * stayed on another process) or `cancelled`. `restarts` is how many times the helper had to restart the stream.
 */
export const rebindDataSchema = z.looseObject({
	bound: z.boolean(),
	waitedMs: z.number(),
	pid: z.number().optional(),
	restarts: z.number().optional(),
	/** the helper ended its AX guests first because they were old enough to be about to wedge */
	recycled: z.boolean().optional(),
	reason: z.string().optional(),
});
export type RebindData = z.infer<typeof rebindDataSchema>;

/**
 * `alertButtons` params. No `backend` reads both readers (`ax` first, then `axbridge`); `ax` or `axbridge` reads only
 * that one: one tree read instead of two, errors propagate (nothing else answered), and an `axbridge` read that sees a
 * modal without readable buttons answers `{ buttons: [] }` instead of `null`.
 */
export type AlertButtonsParams = { backend?: "ax" | "axbridge" };

/** `alertButtons`: the system alert / sheet on top, `null` when there is none. */
export const alertButtonsDataSchema = z
	.object({
		title: z.string().optional(),
		message: z.string().optional(),
		buttons: z.array(wireElementSchema),
	})
	.nullable();
export type AlertButtonsData = z.infer<typeof alertButtonsDataSchema>;

/**
 * `frontmost{bundleId}`: whether that app's process is the one the quiescence stream reports as frontmost. A read of the
 * helper's state (one launchd lookup), no tree read and no waiting. `pid` is the bundle's process (absent when it is not
 * running), `frontmostPid` the stream's (absent while no stream has reported).
 */
export const frontmostDataSchema = z.looseObject({
	frontmost: z.boolean(),
	pid: z.number().optional(),
	frontmostPid: z.number().optional(),
});
export type FrontmostData = z.infer<typeof frontmostDataSchema>;

/**
 * `launch{bundleId, args?, env?, terminateRunning?}`: the helper starts the app in the process that already holds
 * CoreSimulator (no `simctl` process per launch). `args` follow the executable, `env` reaches the app as given, and
 * `terminateRunning` (default true) ends a running instance first; false brings a running app to the front instead.
 * `pid` is the process that is running when the op answers.
 */
export const launchDataSchema = z.looseObject({ pid: z.number() });
export type LaunchData = z.infer<typeof launchDataSchema>;

/** `terminate{bundleId}`: `terminated: false` says nothing was running, which is the wanted state, not an error. */
export const terminateDataSchema = z.looseObject({ terminated: z.boolean() });
export type TerminateData = z.infer<typeof terminateDataSchema>;

/**
 * `orientation`: a real read may also say `faceUp` / `faceDown` / `unknown` (flat device); `source` tells
 * whether the value was read from the device, is the last one this helper wrote, or is an assumed portrait. A write
 * answers once the rotation animation is over, since touches sent during it are dropped.
 */
export const orientationDataSchema = z.object({
	orientation: z.enum([
		"portrait",
		"portraitUpsideDown",
		"landscapeLeft",
		"landscapeRight",
		"faceUp",
		"faceDown",
		"unknown",
	]),
	source: z.enum(["device", "written", "assumed"]).optional(),
	/** after a write: whether the screen stopped moving (300 ms quiet, 3 s cap); absent on a read or without a stream */
	settled: z.boolean().optional(),
});
export type OrientationData = z.infer<typeof orientationDataSchema>;

/**
 * `axWedge{recover?}`: the helper's check for a wedged accessibility service (both readers silent + the marker in the
 * sim log → backboardd restarted). `recover: true` runs the check now (or joins the one in flight) and answers when it
 * is over; nothing runs once `restarts` reached `maxRestarts` (`WARDEN_SIMD_AX_WEDGE_RESTARTS`).
 */
export const axWedgeDataSchema = z.looseObject({
	restarts: z.number(),
	maxRestarts: z.number(),
	recovering: z.boolean(),
	/** `recover: true` only: what the check this ask ran (or joined) found; absent when none ran (budget spent) */
	checked: z.enum(["restarted", "not-wedged", "failed"]).optional(),
	last: z
		.discriminatedUnion("outcome", [
			z.looseObject({ outcome: z.literal("restarted"), agoMs: z.number(), ms: z.number().optional() }),
			z.looseObject({ outcome: z.literal("not-wedged"), agoMs: z.number() }),
			z.looseObject({ outcome: z.literal("failed"), agoMs: z.number(), error: z.string() }),
		])
		.optional(),
});
export type AxWedgeData = z.infer<typeof axWedgeDataSchema>;

/** Ops whose `data` the client validates and types; every other op's data stays `unknown`. */
export const opSchemas = {
	health: healthDataSchema,
	snapshot: snapshotDataSchema,
	elementAtPoint: elementAtPointDataSchema,
	screenshot: screenshotDataSchema,
	settle: settleDataSchema,
	rebind: rebindDataSchema,
	alertButtons: alertButtonsDataSchema,
	frontmost: frontmostDataSchema,
	orientation: orientationDataSchema,
	launch: launchDataSchema,
	terminate: terminateDataSchema,
	axWedge: axWedgeDataSchema,
} as const;

export type OpDataMap = {
	health: HealthData;
	snapshot: SnapshotData;
	elementAtPoint: WireElement | null;
	screenshot: ScreenshotData;
	settle: SettleData;
	rebind: RebindData;
	alertButtons: AlertButtonsData;
	frontmost: FrontmostData;
	orientation: OrientationData;
	launch: LaunchData;
	terminate: TerminateData;
	axWedge: AxWedgeData;
};

export type OpData<Op extends string> = Op extends keyof OpDataMap ? OpDataMap[Op] : unknown;

export function hasOpSchema(op: string): op is keyof typeof opSchemas {
	return Object.hasOwn(opSchemas, op);
}

// ---------- error mapping ----------

const DRIVER_CODES: ReadonlySet<string> = new Set<DriverErrorCode>([
	"E_HELPER_MISSING",
	"E_HELPER_CRASHED",
	"E_TIMEOUT",
	"E_NOT_BOOTED",
	"E_UNKNOWN_DEVICE",
	"E_AX_UNAVAILABLE",
	"E_APP_UNAVAILABLE",
	"E_APP_NOT_RESPONDING",
	"E_NO_ELEMENT",
	"E_STALE_REF",
	"E_UNSUPPORTED",
	"E_UNSUPPORTED_TEXT",
	"E_HID",
	"E_IO",
	"E_BAD_REQUEST",
	"E_INTERNAL",
	"E_DEVICE_LOCKED",
	"E_REFUSED",
]);

function isDriverCode(code: string): code is DriverErrorCode {
	return DRIVER_CODES.has(code);
}

/** Wire code → `DriverErrorCode`: `E_UNKNOWN_UDID` is `E_UNKNOWN_DEVICE`, unknown codes are `E_INTERNAL` (code kept in `detail`). */
export function mapWireError(wire: WireError): DriverError {
	const retryable = wire.retryable === undefined ? {} : { retryable: wire.retryable };
	if (wire.code === "E_UNKNOWN_UDID") {
		return driverError("E_UNKNOWN_DEVICE", wire.message, { ...retryable, detail: wire.detail });
	}
	if (isDriverCode(wire.code)) return driverError(wire.code, wire.message, { ...retryable, detail: wire.detail });
	return driverError("E_INTERNAL", wire.message, {
		...retryable,
		detail: { wireCode: wire.code, ...(wire.detail !== undefined ? { wireDetail: wire.detail } : {}) },
	});
}

// ---------- framing ----------

/** the request-line cap a served driver passes to its splitter (8 MiB of UTF-8); a splitter has no cap unless given one */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;

export type LineSplitter = {
	/** feed raw bytes; returns the complete lines (without `\n` / `\r\n`, blanks dropped) */
	push(chunk: Uint8Array): string[];
	/** the unterminated tail (a crashed helper may leave one) */
	rest(): string;
	/** true once a line went past the cap */
	overflowed(): boolean;
};

export type LineSplitterOptions = {
	/** longest line held, in UTF-8 bytes; absent = unbounded (a reply from warden's own helper may be a large inline screenshot) */
	maxLineBytes?: number;
	/** called for each line past the cap (it is dropped); `push` never throws, so a socket callback stays safe */
	onOverflow?: (error: Error) => void;
};

/**
 * Newline framing that is safe against chunk boundaries inside a line or a UTF-8 sequence. With `maxLineBytes`
 * set, a line longer than it is not buffered: what was held is dropped, the rest of that line is skipped up to its
 * newline, and `onOverflow` is told. Callers without `onOverflow` just lose that one line. Without it, nothing is
 * dropped: the helper clients read replies that can be large (an inline screenshot), and only the served driver
 * caps what a client sends it.
 */
export function createLineSplitter(options: LineSplitterOptions = {}): LineSplitter {
	const max = options.maxLineBytes ?? Number.POSITIVE_INFINITY;
	const decoder = new TextDecoder("utf-8");
	let buffer = "";
	let skipping = false;
	let overflowed = false;
	// a JS string's UTF-8 size is at most 3 bytes per UTF-16 unit: only count when it could be over
	const tooLong = (text: string) => text.length * 3 > max && Buffer.byteLength(text, "utf8") > max;
	const overflow = () => {
		overflowed = true;
		options.onOverflow?.(new Error(`line longer than ${max} bytes dropped`));
	};
	return {
		push(chunk) {
			buffer += decoder.decode(chunk, { stream: true });
			const pieces = buffer.split("\n");
			buffer = pieces.pop() ?? "";
			// the first piece finishes a line that already went over the cap
			const complete = skipping && pieces.length > 0 ? pieces.slice(1) : skipping ? [] : pieces;
			if (pieces.length > 0) skipping = false;
			if (skipping) buffer = "";
			const lines: string[] = [];
			for (const piece of complete) {
				if (tooLong(piece)) overflow();
				else lines.push(piece);
			}
			if (!skipping && tooLong(buffer)) {
				buffer = "";
				skipping = true;
				overflow();
			}
			return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line)).filter((line) => line.length > 0);
		},
		rest: () => buffer,
		overflowed: () => overflowed,
	};
}

export type SimdRequest = { id: string; op: string; timeoutMs?: number } & Record<string, unknown>;

export function encodeRequest(request: SimdRequest): string {
	return `${JSON.stringify(request)}\n`;
}
