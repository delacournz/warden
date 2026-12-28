import { describe, expect, test } from "bun:test";
import { createPlayer, type DecoderLike, type PictureLike } from "./player";
import type { AccessUnit } from "./protocol";

const unit = (seq: number, key = false, codec = "avc1.640028"): AccessUnit => ({
	seq,
	key,
	ptsUs: seq * 1000,
	...(key ? { codec } : {}),
	data: btoa(`u${seq}`),
});

function setup() {
	let now = 0;
	let queued = 0;
	const log: string[] = [];
	const asks: number[] = [];
	let hooks: { output: (picture: PictureLike) => void; error: (error: Error) => void } | undefined;
	const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: () => log.push("draw") }) };
	const made = createPlayer(canvas, {
		onNeedKeyframe: () => asks.push(now),
		now: () => now,
		createDecoder: (init): DecoderLike => {
			hooks = init;
			const decoder = {
				state: "unconfigured" as DecoderLike["state"],
				get decodeQueueSize() {
					return queued;
				},
				configure: (config: { codec: string }) => {
					decoder.state = "configured";
					log.push(`configure ${config.codec}`);
				},
				decode: (chunk: { type: string; timestamp: number }) => {
					queued += 1;
					log.push(`${chunk.type} ${chunk.timestamp}`);
				},
				close: () => {
					decoder.state = "closed";
					log.push("close");
				},
			};
			return decoder;
		},
		createChunk: (init) => init,
	});
	if (!made.success) throw new Error(made.error);
	return {
		player: made.data,
		canvas,
		log,
		asks,
		backlog: (units: number) => {
			queued = units;
		},
		tick: (ms: number) => {
			now += ms;
		},
		picture: (w: number, h: number) =>
			hooks?.output({ displayWidth: w, displayHeight: h, close: () => log.push("free") }),
		fail: () => hooks?.error(new Error("bad data")),
	};
}

/** a real canvas fits, so a view passes its own */
type Fits<T extends Parameters<typeof createPlayer>[0]> = T;
export type RealCanvasFits = Fits<HTMLCanvasElement>;

describe("player", () => {
	test("configures from the first key and decodes on from it; earlier units ask for a key", () => {
		const p = setup();
		p.player.push([unit(1)]);
		expect(p.log).toEqual([]);
		expect(p.asks).toHaveLength(1);
		p.player.push([unit(2, true), unit(3)]);
		expect(p.log).toEqual(["configure avc1.640028", "key 2000", "delta 3000"]);
	});

	test("a decoder that falls behind skips to the next key instead of playing late", () => {
		const p = setup();
		p.player.push([unit(1, true)]);
		p.backlog(9);
		p.player.push([unit(2), unit(3)]);
		expect(p.asks).toHaveLength(1);
		p.backlog(0);
		p.player.push([unit(4), unit(5, true), unit(6)]);
		expect(p.log).toEqual(["configure avc1.640028", "key 1000", "key 5000", "delta 6000"]);
	});

	test("many units in one push are not a decoder that is behind", () => {
		const p = setup();
		p.player.push([unit(1, true), ...Array.from({ length: 30 }, (_, i) => unit(i + 2))]);
		expect(p.asks).toHaveLength(0);
		expect(p.log).toHaveLength(32);
	});

	test("a gap skips to the next key and asks for one, again only after a while", () => {
		const p = setup();
		p.player.push([unit(1, true), unit(3)]);
		p.player.push([unit(4)]);
		expect(p.asks).toHaveLength(1);
		p.tick(1_000);
		p.player.push([unit(5)]);
		expect(p.asks).toHaveLength(2);
		p.player.push([unit(6, true), unit(7)]);
		expect(p.log.slice(1)).toEqual(["key 1000", "key 6000", "delta 7000"]);
	});

	test("a key that starts a later stretch needs no asking", () => {
		const p = setup();
		p.player.push([unit(1, true), unit(9, true)]);
		expect(p.asks).toEqual([]);
	});

	test("units already decoded are ignored", () => {
		const p = setup();
		p.player.push([unit(1, true), unit(2)]);
		p.player.push([unit(2), unit(3)]);
		expect(p.log.slice(1)).toEqual(["key 1000", "delta 2000", "delta 3000"]);
		expect(p.asks).toEqual([]);
	});

	test("a decoder error starts a new decoder on the next key", () => {
		const p = setup();
		p.player.push([unit(1, true)]);
		p.fail();
		expect(p.asks).toHaveLength(1);
		p.player.push([unit(2), unit(3, true)]);
		expect(p.log.slice(-2)).toEqual(["configure avc1.640028", "key 3000"]);
	});

	test("another codec configures again; the same one does not", () => {
		const p = setup();
		p.player.push([unit(1, true), unit(2, true), unit(3, true, "avc1.42c01f")]);
		expect(p.log.filter((l) => l.startsWith("configure"))).toEqual(["configure avc1.640028", "configure avc1.42c01f"]);
	});

	test("each picture sizes the canvas, is drawn, and is freed; none is drawn after close", () => {
		const p = setup();
		p.player.push([unit(1, true)]);
		p.picture(588, 1280);
		expect([p.canvas.width, p.canvas.height]).toEqual([588, 1280]);
		expect(p.log.slice(-2)).toEqual(["draw", "free"]);
		p.player.close();
		p.player.close();
		p.picture(588, 1280);
		p.player.push([unit(2)]);
		expect(p.log.slice(-2)).toEqual(["close", "free"]);
	});

	test("no WebCodecs is an error, not a throw", () => {
		const made = createPlayer(
			{ width: 0, height: 0, getContext: () => ({ drawImage: () => undefined }) },
			{
				onNeedKeyframe: () => undefined,
			}
		);
		expect(made.success).toBe(false);
	});
});
