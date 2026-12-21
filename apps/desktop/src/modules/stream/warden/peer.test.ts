import { describe, expect, test } from "bun:test";
import { createWardenPeer, type PeerLike } from "./peer.ts";
import type { Outbound } from "./signal.ts";

type Channel = {
	label: string;
	readyState: string;
	sent: string[];
	send: (d: string) => void;
	onopen: (() => void) | null;
	onclose: (() => void) | null;
};

function fakePc() {
	const calls: string[] = [];
	let remote = false;
	const pc: PeerLike & { fire: (name: string, e: unknown) => void } = {
		connectionState: "new",
		onicecandidate: null,
		ontrack: null,
		ondatachannel: null,
		onconnectionstatechange: null,
		setRemoteDescription: async (d) => {
			calls.push(`remote ${d.type}`);
			remote = true;
		},
		createAnswer: async () => ({ type: "answer", sdp: "a=answer" }),
		setLocalDescription: async (d) => void calls.push(`local ${d?.type}`),
		addIceCandidate: async (c) => {
			if (!remote) throw new Error("no remote description");
			calls.push(`add ${c?.candidate ?? "end"}`);
		},
		getStats: async () => new Map(),
		close: () => void calls.push("close"),
		fire: (name, e) => {
			const handler = Reflect.get(pc, `on${name}`);
			if (typeof handler === "function") handler(e);
		},
	};
	return { pc, calls };
}

function channel(label: string): Channel {
	const c: Channel = {
		label,
		readyState: "connecting",
		sent: [],
		send: (d) => void c.sent.push(d),
		onopen: null,
		onclose: null,
	};
	return c;
}

function peer() {
	const { pc, calls } = fakePc();
	const out: Outbound[] = [];
	const states: string[] = [];
	const ready: boolean[] = [];
	const p = createWardenPeer({
		iceServers: [],
		send: (line) => out.push(line),
		onTrack: () => undefined,
		onState: (s) => states.push(s),
		onInputReady: (r) => ready.push(r),
		createPeer: () => pc,
	});
	return { p, pc, calls, out, states, ready };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("createWardenPeer", () => {
	test("answers the offer, applying candidates that came early only after it", async () => {
		const t = peer();
		t.p.handle({
			t: "candidate",
			candidate: "candidate:1 1 udp 1 10.0.0.2 5000 typ host",
			sdpMid: "0",
			sdpMLineIndex: 0,
		});
		t.p.handle({ t: "offer", sdp: "v=0" });
		t.p.handle({ t: "end-of-candidates" });
		await tick();
		await tick();
		expect(t.calls).toEqual([
			"remote offer",
			"add candidate:1 1 udp 1 10.0.0.2 5000 typ host",
			"add end",
			"local answer",
		]);
		expect(t.out).toEqual([{ t: "answer", sdp: "a=answer" }]);
	});

	test("sends its own candidates except mDNS ones, then end-of-candidates", () => {
		const t = peer();
		t.pc.fire("icecandidate", {
			candidate: { candidate: "candidate:1 1 udp 1 abc.local 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 },
		});
		t.pc.fire("icecandidate", {
			candidate: { candidate: "candidate:2 1 udp 1 10.0.0.3 5001 typ srflx", sdpMid: "0", sdpMLineIndex: 0 },
		});
		t.pc.fire("icecandidate", { candidate: null });
		expect(t.out).toEqual([
			{ t: "candidate", candidate: "candidate:2 1 udp 1 10.0.0.3 5001 typ srflx", sdpMid: "0", sdpMLineIndex: 0 },
			{ t: "end-of-candidates" },
		]);
	});

	test("input frames ride the publisher's channels: moves on input-moves, the rest on input", () => {
		const t = peer();
		expect(t.p.sendFrame({ type: "goHome" })).toBe(false);
		const input = channel("input");
		const moves = channel("input-moves");
		t.pc.fire("datachannel", { channel: input });
		t.pc.fire("datachannel", { channel: moves });
		input.readyState = "open";
		input.onopen?.();
		moves.readyState = "open";
		moves.onopen?.();
		expect(t.ready).toEqual([true]);
		expect(t.p.sendFrame({ type: "touch", phase: "down", x: 1, y: 2 })).toBe(true);
		expect(t.p.sendFrame({ type: "touch", phase: "move", x: 2, y: 3 })).toBe(true);
		expect(t.p.sendFrame({ type: "multiTouch", phase: "move", touches: [{ id: 0, x: 1, y: 1 }] })).toBe(true);
		expect(input.sent.map((d) => JSON.parse(d).phase)).toEqual(["down"]);
		expect(moves.sent.length).toBe(2);
		input.readyState = "closed";
		input.onclose?.();
		expect(t.ready).toEqual([true, false]);
	});

	test("reports state changes and closes without telling the publisher (the CLI ends it)", () => {
		const t = peer();
		t.pc.connectionState = "connected";
		t.pc.fire("connectionstatechange", {});
		t.p.close();
		expect(t.states).toEqual(["connected"]);
		expect(t.calls).toEqual(["close"]);
		expect(t.out).toEqual([]);
	});
});
