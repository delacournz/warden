import { Channel } from "@tauri-apps/api/core";
import { call } from "../../../core/api/device.api.ts";
import type { VideoSize } from "../stream-session.ts";

/** The native view's commands (`src-tauri/src/native_view/`), which only the Linux app has. */

/** The screen box in CSS pixels; `turned` as in `pictureStyle`'s landscape. */
export type Place = { x: number; y: number; width: number; height: number; turned: boolean };

/** `picture`: a stream's first frame is up, or its size changed. `no-decoder`: nothing on this system can decode it. */
export type PictureEvent = ({ t: "picture" } & VideoSize) | { t: "no-decoder" };

export function watchPicture(onEvent: (event: PictureEvent) => void): Promise<void> {
	const channel = new Channel<PictureEvent>();
	channel.onmessage = onEvent;
	return call<void>("native_view_watch", { onEvent: channel });
}

/** `command`: what installs a decoder on this distribution, when known. `automatic`: the app can run it itself. */
export type DecoderState = { ready: boolean; command: string | null; automatic: boolean };

export const decoderState = (retry: boolean) => call<DecoderState>("native_view_decoder", { retry });
export const installDecoder = () => call<void>("native_view_install_decoder");

export const placePicture = (place: Place | null) => call<void>("native_view_place", { place });
export const decodedFrames = () => call<number>("native_view_decoded");

export type PeerCandidate = { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null };
export type PeerEvent =
	| { t: "candidate"; candidate: PeerCandidate | null }
	| { t: "state"; state: string }
	| { t: "channel"; label: string; open: boolean };

export function openPeer(iceServers: RTCIceServer[], onEvent: (event: PeerEvent) => void): Promise<void> {
	const channel = new Channel<PeerEvent>();
	channel.onmessage = onEvent;
	const servers = iceServers.map((s) => ({ ...s, urls: [s.urls].flat() }));
	return call<void>("native_peer_open", { iceServers: servers, onEvent: channel });
}

export const answerOffer = (offer: string) => call<string>("native_peer_answer", { offer });
export const addCandidate = (candidate: PeerCandidate) => call<void>("native_peer_candidate", { candidate });
export const sendOn = (channel: string, data: string) => call<void>("native_peer_send", { channel, data });
export const closePeer = () => call<void>("native_peer_close");
