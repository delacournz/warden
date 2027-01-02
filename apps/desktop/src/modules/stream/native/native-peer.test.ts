import { describe, expect, test } from "bun:test";
import type { InputFrame } from "../../../core/api/device.api.ts";
import { createWardenPeer } from "../warden/peer.ts";
import type { Outbound } from "../warden/signal.ts";
import { createNativePeer, type NativePeerApi } from "./native-peer.ts";
import type { PeerEvent } from "./native-view.api.ts";

const settle = () => new Promise((r) => setTimeout(r, 5));

function rig(open: () => Promise<void> = async () => undefined) {
	const calls: string[] = [];
	const sent: Outbound[] = [];
	const ready: boolean[] = [];
	const errors: string[] = [];
	let emit: (e: PeerEvent) => void = () => undefined;
	const api: NativePeerApi = {
		open: (_servers, onEvent) => {
			emit = onEvent;
			calls.push("open");
			return open();
		},
		answer: async (offer) => {
			calls.push(`answer ${offer}`);
			// Rust gathers as soon as it has answered: a candidate can beat the answer to the page
			emit({ t: "candidate", candidate: { candidate: "candidate:host", sdpMid: "0", sdpMLineIndex: 0 } });
			return "the-answer";
		},
		candidate: async (c) => void calls.push(`candidate ${c.candidate}`),
		send: async (label, data) => void calls.push(`${label} ${data}`),
		close: async () => void calls.push("close"),
		decoded: async () => 42,
	};
	const peer = createWardenPeer({
		iceServers: [],
		send: (line) => sent.push(line),
		onTrack: () => undefined,
		onState: () => undefined,
		onInputReady: (r) => ready.push(r),
		onError: (m) => errors.push(m),
		createPeer: (config) => createNativePeer(config, api),
	});
	return { peer, calls, sent, ready, errors, emit: (e: PeerEvent) => emit(e) };
}

const tap = { type: "touch", phase: "down", x: 1, y: 2 } as InputFrame;
const move = { type: "touch", phase: "move", x: 1, y: 2 } as InputFrame;

describe("the app's own peer behind the window's peer", () => {
	test("answers the offer, then sends its candidates, never before the answer", async () => {
		const r = rig();
		r.peer.handle({ t: "offer", sdp: "the-offer" });
		await settle();
		r.emit({ t: "candidate", candidate: null });
		await settle();
		expect(r.calls).toEqual(["open", "answer the-offer"]);
		expect(r.sent.map((l) => l.t)).toEqual(["answer", "candidate", "end-of-candidates"]);
		expect(r.sent[0]).toEqual({ t: "answer", sdp: "the-answer" });
	});

	test("the publisher's candidates wait for the offer", async () => {
		const r = rig();
		r.peer.handle({ t: "candidate", candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 });
		r.peer.handle({ t: "offer", sdp: "o" });
		await settle();
		// Rust refuses a candidate until it has the offer, and it gets the offer with `answer`
		expect(r.calls).toEqual(["open", "answer o", "candidate candidate:1"]);
	});

	test("input goes out only while its channel is open, moves on theirs", async () => {
		const r = rig();
		expect(r.peer.sendFrame(tap)).toBe(false);
		r.emit({ t: "channel", label: "input", open: true });
		r.emit({ t: "channel", label: "input-moves", open: true });
		expect(r.peer.inputReady()).toBe(true);
		expect(r.peer.sendFrame(tap)).toBe(true);
		expect(r.peer.sendFrame(move)).toBe(true);
		r.emit({ t: "channel", label: "input", open: false });
		expect(r.peer.inputReady()).toBe(false);
		expect(r.ready).toEqual([true, false]);
		await settle();
		expect(r.calls.slice(1)).toEqual([`input ${JSON.stringify(tap)}`, `input-moves ${JSON.stringify(move)}`]);
	});

	test("a peer that could not open is reported", async () => {
		const r = rig(() => Promise.reject(new Error("no sockets")));
		r.peer.handle({ t: "offer", sdp: "o" });
		await settle();
		expect(r.errors).toEqual(["no sockets"]);
	});

	test("stats carry the app's decoded frames; closing closes the app's peer", async () => {
		const r = rig();
		const stats: unknown[] = [];
		(await r.peer.getStats()).forEach((s: unknown) => {
			stats.push(s);
		});
		expect(stats).toEqual([expect.objectContaining({ type: "inbound-rtp", kind: "video", framesDecoded: 42 })]);
		r.peer.close();
		await settle();
		expect(r.calls).toEqual(["open", "close"]);
	});
});
