/** Where a device stream is, as the window shows it. `expired` and `stopped` come from the session. */
export type StreamStatus = "connecting" | "streaming" | "reconnecting" | "expired" | "stopped";
export type StreamError = { code: string; message: string };

/** What a running stream session reports back. */
export type SessionHooks = {
	onStatus: (status: StreamStatus) => void;
	onError: (error: StreamError | null) => void;
};

/**
 * What a stream plays into: the window's `<video>`, or (`native`, Linux) the surface the app draws under the page,
 * where `onShowing` calls back each time a stream's first frame is up.
 */
export type PictureTarget =
	| { kind: "video"; video: HTMLVideoElement }
	| { kind: "native"; onShowing: (showing: () => void) => () => void };

/** Calls `showing` each time the picture starts; returns how to stop listening. */
export function onShowing(target: PictureTarget, showing: () => void): () => void {
	if (target.kind === "native") return target.onShowing(showing);
	target.video.addEventListener("playing", showing);
	return () => target.video.removeEventListener("playing", showing);
}

/** Starts a stream into `target`; returns `stop`. Each session kind brings its own. */
export type StartSession = (target: PictureTarget, hooks: SessionHooks) => () => void;

export type VideoSize = { width: number; height: number };
