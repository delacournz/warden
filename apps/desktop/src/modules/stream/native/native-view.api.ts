import { Channel } from "@tauri-apps/api/core";
import { call } from "../../../core/api/device.api.ts";
import type { VideoSize } from "../stream-session.ts";

/** The native view's commands (`src-tauri/src/native_view/`), which only the Linux app has. */

/** The screen box in CSS pixels; `turned` as in `pictureStyle`'s landscape. */
export type Place = { x: number; y: number; width: number; height: number; turned: boolean };

/** `onPicture` gets the picture's size when a stream's first frame is up, and when the size changes. */
export function watchPicture(onPicture: (size: VideoSize) => void): Promise<void> {
	const channel = new Channel<VideoSize>();
	channel.onmessage = onPicture;
	return call<void>("native_view_watch", { onPicture: channel });
}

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
