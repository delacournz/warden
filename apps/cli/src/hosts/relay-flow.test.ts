import { describe, expect, test } from "bun:test";
import { pacer, SEND_MAX_BYTES, type SendState, sendWhenClear } from "./relay-flow";

const KIB = 1024;

/** How many turns of the event loop `frames` data frames of `bytes` take. */
async function turnsFor(frames: number, bytes: number): Promise<number> {
	let turns = 0;
	const pace = pacer(async () => {
		turns++;
	});
	for (let i = 0; i < frames; i++) await pace(bytes);
	return turns;
}

describe("pacer", () => {
	test("small frames take one turn a MiB, not one each", async () => {
		expect(await turnsFor(64, 16 * KIB)).toBe(0);
		expect(await turnsFor(65, 16 * KIB)).toBe(1);
		expect(await turnsFor(640, 16 * KIB)).toBe(9);
	});

	test("a full frame takes a turn each, after the first", async () => {
		expect(await turnsFor(4, 1024 * KIB)).toBe(3);
	});
});

describe("sendWhenClear", () => {
	/** A socket whose peer reads nothing until `drain`; `largest` is the most it ever had to write at once. */
	function sharedSocket() {
		let unsent = 0;
		let largest = 0;
		let sent = 0;
		const state: SendState = { alive: () => true, held: () => false, backlog: () => unsent };
		const send = (frame: Uint8Array) => {
			sent++;
			unsent += frame.byteLength;
			largest = Math.max(largest, unsent);
		};
		return { state, send, drain: () => (unsent = 0), sent: () => sent, largest: () => largest };
	}

	test("channels released together never put more than one write's worth on their socket", async () => {
		const socket = sharedSocket();
		const frame = new Uint8Array(SEND_MAX_BYTES);
		const channels = Array.from({ length: 8 }, () =>
			sendWhenClear(socket.state, frame, socket.send, async () => {
				await Bun.sleep(1);
				socket.drain();
			})
		);
		expect(await Promise.all(channels)).toEqual(Array(8).fill(true));
		expect(socket.sent()).toBe(8);
		expect(socket.largest()).toBe(SEND_MAX_BYTES);
	});

	test("small frames share a write; the one that would pass the limit waits", async () => {
		const socket = sharedSocket();
		const frame = new Uint8Array(SEND_MAX_BYTES / 4);
		let waits = 0;
		const sleep = async () => {
			waits++;
			socket.drain();
		};
		for (let i = 0; i < 4; i++) await sendWhenClear(socket.state, frame, socket.send, sleep);
		expect(waits).toBe(0);
		await sendWhenClear(socket.state, frame, socket.send, sleep);
		expect(waits).toBe(1);
		expect(socket.largest()).toBe(SEND_MAX_BYTES);
	});

	test("a frame over the limit goes once the socket has nothing unsent, rather than never", async () => {
		const socket = sharedSocket();
		let waits = 0;
		const sleep = async () => {
			waits++;
			socket.drain();
		};
		await sendWhenClear(socket.state, new Uint8Array(1), socket.send, sleep);
		await sendWhenClear(socket.state, new Uint8Array(2 * SEND_MAX_BYTES), socket.send, sleep);
		expect({ waits, sent: socket.sent() }).toEqual({ waits: 1, sent: 2 });
	});

	test("nothing is sent once the socket is gone", async () => {
		const socket = sharedSocket();
		const gone = { ...socket.state, alive: () => false };
		expect(await sendWhenClear(gone, new Uint8Array(1), socket.send, Bun.sleep)).toBe(false);
		expect(socket.sent()).toBe(0);
	});
});
