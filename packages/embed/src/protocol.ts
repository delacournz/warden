import { ok, type Result } from "@delacour/warden-types/result";
import type { InputFrame, Platform } from "./input-frame";

/** The `v` of the `hello` line: bumped when a line changes shape. */
export const STREAM_PROTOCOL_VERSION = 1;

/** One H.264 access unit: Annex-B as base64. A key unit leads with SPS and PPS and names its WebCodecs `codec`. */
export type AccessUnit = { seq: number; key: boolean; ptsUs: number; codec?: string; data: string };

export const EMBED_ERROR_CODES = [
	"NO_LEASE",
	"LEASE_GONE",
	"NOT_OWNER",
	"UNSUPPORTED",
	"SOURCE",
	"NO_SESSION",
] as const;
export type EmbedErrorCode = (typeof EMBED_ERROR_CODES)[number];

export const STREAM_ERROR_CODES = [...EMBED_ERROR_CODES, "USAGE"] as const;
export type StreamErrorCode = (typeof STREAM_ERROR_CODES)[number];

export const STREAM_END_REASONS = ["closed", "lease-released", "lease-expired", "source-failed", "superseded"] as const;
export type StreamEndReason = (typeof STREAM_END_REASONS)[number];

/**
 * What `warden stream` prints, one JSON object per line. `hello` is first (`width` x `height` = the device points
 * input frames use, not the picture's pixels), then `au` lines starting on a key; `end` is last. A refusal is one
 * `error` line alone. After `superseded` another viewer has the device: never restart by itself.
 */
export type StreamOut =
	| { t: "hello"; v: 1; platform: Platform; name: string; width: number; height: number; watch: boolean }
	| ({ t: "au" } & AccessUnit)
	| { t: "input-error"; type: string; message: string }
	| { t: "end"; reason: StreamEndReason; message?: string }
	| { t: "error"; code: StreamErrorCode; message: string };

/** What `warden stream` reads on stdin, one JSON object per line. The end of stdin means `close`. */
export type StreamIn = { t: "input"; frame: InputFrame } | { t: "keyframe" } | { t: "close" };

export function encodeLine(message: StreamOut | StreamIn): string {
	return `${JSON.stringify(message)}\n`;
}

type Fields = Record<string, unknown>;

function objectOf(line: string): Fields | undefined {
	try {
		const parsed: unknown = JSON.parse(line);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Fields) : undefined;
	} catch {
		return undefined;
	}
}

const refused = (error: string) => ({ success: false as const, error });
const isText = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isFlag = (value: unknown): value is boolean => typeof value === "boolean";
const oneOf = (values: readonly string[], value: unknown): boolean => isText(value) && values.includes(value);

/** Whether each `t` has the fields its type says. */
const OUT_CHECKS: Readonly<Record<string, (m: Fields) => boolean>> = {
	hello: (m) =>
		m.v === STREAM_PROTOCOL_VERSION &&
		oneOf(["ios", "android"], m.platform) &&
		isText(m.name) &&
		isNumber(m.width) &&
		isNumber(m.height) &&
		isFlag(m.watch),
	au: (m) =>
		isNumber(m.seq) &&
		isFlag(m.key) &&
		isNumber(m.ptsUs) &&
		isText(m.data) &&
		(m.codec === undefined || isText(m.codec)),
	"input-error": (m) => isText(m.type) && isText(m.message),
	end: (m) => oneOf(STREAM_END_REASONS, m.reason) && (m.message === undefined || isText(m.message)),
	error: (m) => oneOf(STREAM_ERROR_CODES, m.code) && isText(m.message),
};

/** One line of `warden stream`'s stdout. */
export function parseStreamOut(line: string): Result<StreamOut, string> {
	const message = objectOf(line);
	if (message === undefined) return refused("not a JSON object");
	const check = isText(message.t) && Object.hasOwn(OUT_CHECKS, message.t) ? OUT_CHECKS[message.t] : undefined;
	if (check === undefined) return refused("unknown message type");
	return check(message) ? ok(message as StreamOut) : refused(`a malformed ${message.t} message`);
}

/**
 * One line of `warden stream`'s stdin. A frame is checked for its `type` only: the device side refuses one it cannot
 * apply with an `input-error`. Errors never quote the line, which may hold typed text.
 */
export function parseStreamIn(line: string): Result<StreamIn, string> {
	const message = objectOf(line);
	if (message === undefined) return refused("not a JSON object");
	if (message.t === "keyframe" || message.t === "close") return ok({ t: message.t });
	if (message.t !== "input") return refused("t must be input, keyframe or close");
	const { frame } = message;
	if (typeof frame !== "object" || frame === null || !isText(Reflect.get(frame, "type"))) {
		return refused("input needs a frame with a type");
	}
	return ok({ t: "input", frame: frame as InputFrame });
}
