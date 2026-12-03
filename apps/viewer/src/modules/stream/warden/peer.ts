import type { InputFrame } from "../../../core/api/device.api.ts";
import { type Inbound, isMdnsCandidate, type Outbound } from "./signal.ts";

type Candidate = { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null };
type Description = { type: "offer" | "answer" | "pranswer" | "rollback"; sdp?: string };
type Channel = {
	label: string;
	readyState: string;
	send: (data: string) => void;
	onopen: (() => void) | null;
	onclose: (() => void) | null;
};

/** The slice of `RTCPeerConnection` the window uses, so tests can fake it. */
export type PeerLike = {
	connectionState: string;
	onicecandidate: ((e: { candidate: Candidate | null }) => void) | null;
	ontrack: ((e: { track: MediaStreamTrack; streams: readonly MediaStream[] }) => void) | null;
	ondatachannel: ((e: { channel: Channel }) => void) | null;
	onconnectionstatechange: (() => void) | null;
	setRemoteDescription: (d: Description) => Promise<void>;
	createAnswer: () => Promise<Description>;
	setLocalDescription: (d?: Description) => Promise<void>;
	addIceCandidate: (c?: Candidate | null) => Promise<void>;
	getStats: () => Promise<Map<string, unknown> | RTCStatsReport>;
	close: () => void;
};

export type PeerDeps = {
	iceServers: RTCIceServer[];
	/** a line for the publisher (Rust passes it to the CLI) */
	send: (line: Outbound) => void;
	onTrack: (stream: MediaStream) => void;
	onState: (state: string) => void;
	/** the `input` channel opened or closed */
	onInputReady: (ready: boolean) => void;
	onError?: (message: string) => void;
	createPeer?: (config: RTCConfiguration) => PeerLike;
};

export type WardenPeer = {
	/** one line from the publisher */
	handle: (line: Inbound) => void;
	/** an input frame on the publisher's data channels; false when they are not open */
	sendFrame: (frame: InputFrame) => boolean;
	inputReady: () => boolean;
	getStats: () => Promise<Map<string, unknown> | RTCStatsReport>;
	close: () => void;
};

const isMove = (frame: InputFrame) => (frame.type === "touch" || frame.type === "multiTouch") && frame.phase === "move";

function messageOf(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/**
 * The window's side of `warden-stream`'s WebRTC session: it answers the publisher's offer, trickles its own candidates
 * (never WebKit's `.local` one) and holds remote candidates until the offer is applied. The video track goes to
 * `onTrack`; input frames go out on the publisher's channels (`input-moves`, unordered and unretransmitted, for moves;
 * `input` for the rest). Closing never sends `close`: the CLI ends the publisher when the window goes.
 */
export function createWardenPeer(deps: PeerDeps): WardenPeer {
	const pc = (deps.createPeer ?? ((c) => new RTCPeerConnection(c) as unknown as PeerLike))({
		iceServers: deps.iceServers,
		bundlePolicy: "max-bundle",
	});
	const channels = new Map<string, Channel>();
	let remoteSet = false;
	let closed = false;
	let queue: Array<Candidate | null> = [];
	let chain: Promise<void> = Promise.resolve();
	const report = (e: unknown) => deps.onError?.(messageOf(e));
	const later = (step: () => Promise<void>) => {
		chain = chain.then(step).catch(report);
	};
	const send = (line: Outbound) => {
		if (!closed) deps.send(line);
	};

	pc.onicecandidate = (e) => {
		if (e.candidate === null) return send({ t: "end-of-candidates" });
		const { candidate, sdpMid, sdpMLineIndex } = e.candidate;
		if (candidate === "" || isMdnsCandidate(candidate)) return;
		send({
			t: "candidate",
			candidate,
			...(sdpMid != null ? { sdpMid } : {}),
			...(sdpMLineIndex != null ? { sdpMLineIndex } : {}),
		});
	};
	pc.ontrack = (e) => deps.onTrack(e.streams[0] ?? new MediaStream([e.track]));
	pc.onconnectionstatechange = () => deps.onState(pc.connectionState);
	pc.ondatachannel = (e) => {
		const channel = e.channel;
		channels.set(channel.label, channel);
		if (channel.label !== "input") return;
		channel.onopen = () => deps.onInputReady(true);
		channel.onclose = () => deps.onInputReady(false);
		if (channel.readyState === "open") deps.onInputReady(true);
	};

	/** End-of-candidates is advisory: WebKit may refuse a null candidate, which changes nothing. */
	const apply = (c: Candidate | null) =>
		c === null ? pc.addIceCandidate(null).catch(() => undefined) : pc.addIceCandidate(c);
	const addCandidate = (c: Candidate | null) => {
		if (!remoteSet) {
			queue.push(c);
			return;
		}
		later(() => apply(c));
	};

	const answer = (sdp: string) =>
		later(async () => {
			await pc.setRemoteDescription({ type: "offer", sdp });
			remoteSet = true;
			const held = queue;
			queue = [];
			for (const c of held) await apply(c).catch(report);
			const local = await pc.createAnswer();
			await pc.setLocalDescription(local);
			if (local.sdp) send({ t: "answer", sdp: local.sdp });
		});

	const open = (label: string) => {
		const c = channels.get(label);
		return c && c.readyState === "open" ? c : undefined;
	};

	return {
		handle(line) {
			if (closed) return;
			if (line.t === "offer") answer(line.sdp);
			else if (line.t === "candidate") {
				if (line.candidate !== "") {
					addCandidate({
						candidate: line.candidate,
						sdpMid: line.sdpMid ?? "0",
						sdpMLineIndex: line.sdpMLineIndex ?? 0,
					});
				}
			} else if (line.t === "end-of-candidates") addCandidate(null);
		},
		sendFrame(frame) {
			const channel = (isMove(frame) ? open("input-moves") : undefined) ?? open("input");
			if (!channel) return false;
			channel.send(JSON.stringify(frame));
			return true;
		},
		inputReady: () => open("input") !== undefined,
		getStats: () => pc.getStats(),
		close() {
			if (closed) return;
			closed = true;
			pc.close();
		},
	};
}
