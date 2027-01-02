import type { PeerLike } from "../warden/peer.ts";
import * as native from "./native-view.api.ts";

export type NativePeerApi = {
	open: typeof native.openPeer;
	answer: typeof native.answerOffer;
	candidate: typeof native.addCandidate;
	send: typeof native.sendOn;
	close: typeof native.closePeer;
	decoded: typeof native.decodedFrames;
};

const API: NativePeerApi = {
	open: native.openPeer,
	answer: native.answerOffer,
	candidate: native.addCandidate,
	send: native.sendOn,
	close: native.closePeer,
	decoded: native.decodedFrames,
};

type Channel = Parameters<NonNullable<PeerLike["ondatachannel"]>>[0]["channel"];

/**
 * The app's own WebRTC peer (`native_view/peer.rs`) in the shape of the `RTCPeerConnection` this webview lacks. There
 * is no track: the app decodes and draws the video itself.
 */
export function createNativePeer(config: RTCConfiguration, api: NativePeerApi = API): PeerLike {
	const channels = new Map<string, Channel>();
	let answer = "";
	let answered = false;
	let held: Array<native.PeerCandidate | null> = [];

	const peer: PeerLike = {
		connectionState: "new",
		onicecandidate: null,
		ontrack: null,
		ondatachannel: null,
		onconnectionstatechange: null,
		async setRemoteDescription(d) {
			await opened;
			// Rust takes the offer and answers it in one step, and the publisher's candidates follow this at once
			answer = await api.answer(d.sdp ?? "");
		},
		createAnswer: async () => ({ type: "answer", sdp: answer }),
		async setLocalDescription() {
			// the caller sends the answer once this resolves; the publisher must have it before any candidate
			setTimeout(() => {
				answered = true;
				for (const candidate of held.splice(0)) peer.onicecandidate?.({ candidate });
			}, 0);
		},
		addIceCandidate: async (c) => {
			if (c) await api.candidate(c);
		},
		getStats: async () =>
			new Map<string, unknown>([
				[
					"video",
					{ type: "inbound-rtp", kind: "video", framesDecoded: await api.decoded(), timestamp: performance.now() },
				],
			]),
		close() {
			held = [];
			void opened.then(api.close).catch(() => undefined);
		},
	};

	const onChannel = (label: string, open: boolean) => {
		const known = channels.get(label);
		if (known) {
			known.readyState = open ? "open" : "closed";
			(open ? known.onopen : known.onclose)?.();
			return;
		}
		if (!open) return;
		const channel: Channel = {
			label,
			readyState: "open",
			send: (data) => void api.send(label, data).catch(() => undefined),
			onopen: null,
			onclose: null,
		};
		channels.set(label, channel);
		peer.ondatachannel?.({ channel });
	};

	const opened = api.open(config.iceServers ?? [], (event) => {
		if (event.t === "channel") return onChannel(event.label, event.open);
		if (event.t === "state") {
			peer.connectionState = event.state;
			peer.onconnectionstatechange?.();
			return;
		}
		if (answered) peer.onicecandidate?.({ candidate: event.candidate });
		else held.push(event.candidate);
	});
	// reported where it is awaited; without an offer nobody awaits it
	opened.catch(() => undefined);
	return peer;
}
