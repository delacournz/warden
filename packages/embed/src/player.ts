import { ok, type Result } from "@delacour/warden-types/result";
import type { AccessUnit } from "./protocol";

/** What the player uses of a `VideoFrame`. */
export type PictureLike = { displayWidth: number; displayHeight: number; close(): void };

/** What the player uses of a `VideoDecoder`. */
export type DecoderLike = {
	readonly state: "unconfigured" | "configured" | "closed";
	/** units handed over and not decoded yet */
	readonly decodeQueueSize?: number;
	configure(config: { codec: string; optimizeForLatency: boolean }): void;
	decode(chunk: unknown): void;
	close(): void;
};

type ChunkInit = { type: "key" | "delta"; timestamp: number; data: Uint8Array<ArrayBuffer> };
type DecoderInit = { output: (picture: PictureLike) => void; error: (error: Error) => void };
type CanvasLike = {
	width: number;
	height: number;
	getContext(kind: "2d"): { drawImage(picture: never, x: number, y: number): unknown } | null;
};

export type PlayerOptions = {
	/** the stream has to send a keyframe before anything more can be shown: pass it on as `{"t":"keyframe"}` */
	onNeedKeyframe: () => void;
	/** a decoder failure, for a log; the player goes on with the next keyframe */
	onError?: (message: string) => void;
	now?: () => number;
	createDecoder?: (init: DecoderInit) => DecoderLike;
	createChunk?: (init: ChunkInit) => unknown;
};

export type Player = {
	/** units in stream order, as `warden stream` sent them; ones it already has are ignored */
	push(units: readonly AccessUnit[]): void;
	close(): void;
};

/** a keyframe that has not come by then is asked for again */
const ASK_AGAIN_MS = 1_000;
/** a decoder this far behind skips to the next keyframe rather than play late */
const MAX_DECODE_QUEUE = 8;

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/**
 * Plays access units on a canvas with WebCodecs. The canvas takes the picture's size; scale it with CSS. After a gap
 * or a decoder error nothing is drawn until the next keyframe, so a broken picture is never shown. One player per
 * stream: `seq` starts over with the next one.
 */
export function createPlayer(canvas: CanvasLike, options: PlayerOptions): Result<Player, string> {
	if (options.createDecoder === undefined && typeof globalThis.VideoDecoder !== "function") {
		return { success: false, error: "this view has no WebCodecs VideoDecoder" };
	}
	const context = canvas.getContext("2d");
	if (context === null) return { success: false, error: "the canvas has no 2d context" };
	const now = options.now ?? (() => performance.now());
	const createDecoder = options.createDecoder ?? ((init: DecoderInit): DecoderLike => new VideoDecoder(init));
	const createChunk = options.createChunk ?? ((init: ChunkInit) => new EncodedVideoChunk(init));

	let decoder: DecoderLike | undefined;
	let codec: string | undefined;
	let last = 0;
	/** nothing decodes until a key */
	let lost = true;
	let askedAt = Number.NEGATIVE_INFINITY;
	let closed = false;

	const ask = () => {
		if (now() - askedAt < ASK_AGAIN_MS) return;
		askedAt = now();
		options.onNeedKeyframe();
	};

	const draw = (picture: PictureLike) => {
		if (!closed) {
			if (canvas.width !== picture.displayWidth) canvas.width = picture.displayWidth;
			if (canvas.height !== picture.displayHeight) canvas.height = picture.displayHeight;
			context.drawImage(picture as never, 0, 0);
		}
		picture.close();
	};

	const fail = (message: string) => {
		if (closed) return;
		decoder = undefined;
		lost = true;
		options.onError?.(message);
		ask();
	};

	/** The decoder a key unit starts on: the running one, or a new one after an error or for another codec. */
	const decoderFor = (wanted: string): DecoderLike => {
		if (decoder?.state === "configured" && codec === wanted) return decoder;
		if (decoder !== undefined && decoder.state !== "closed") decoder.close();
		const fresh = createDecoder({
			output: draw,
			error: (error) => {
				if (decoder === fresh) fail(error.message);
			},
		});
		fresh.configure({ codec: wanted, optimizeForLatency: true });
		codec = wanted;
		decoder = fresh;
		return fresh;
	};

	/** The decoder for `unit`, or undefined when it cannot be decoded: a delta after a gap or an error. */
	const targetFor = (unit: AccessUnit): DecoderLike | undefined => {
		if (unit.key && unit.codec !== undefined) return decoderFor(unit.codec);
		return lost ? undefined : decoder;
	};

	const play = (unit: AccessUnit) => {
		if (unit.seq !== last + 1) lost = true;
		last = unit.seq;
		try {
			const target = targetFor(unit);
			if (target === undefined) return ask();
			lost = false;
			target.decode(createChunk({ type: unit.key ? "key" : "delta", timestamp: unit.ptsUs, data: bytesOf(unit.data) }));
		} catch (error) {
			fail(error instanceof Error ? error.message : "the decoder failed");
		}
	};

	return ok({
		push(units) {
			if (closed) return;
			// Looked at before the new units go in: a slow call brings many at once, which is no slow decoder.
			if ((decoder?.decodeQueueSize ?? 0) > MAX_DECODE_QUEUE) lost = true;
			for (const unit of units) if (unit.seq > last) play(unit);
		},
		close() {
			if (closed) return;
			closed = true;
			if (decoder !== undefined && decoder.state !== "closed") decoder.close();
		},
	});
}
