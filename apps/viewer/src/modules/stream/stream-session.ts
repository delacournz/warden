/** Where a device stream is, as the window shows it. `expired` and `stopped` come from the session. */
export type StreamStatus = "connecting" | "streaming" | "reconnecting" | "expired" | "stopped";
export type StreamError = { code: string; message: string };

/** What a running stream session reports back. */
export type SessionHooks = {
	onStatus: (status: StreamStatus) => void;
	onError: (error: StreamError | null) => void;
};

/** Starts a stream into a `<video>`; returns `stop`. Each session kind brings its own. */
export type StartSession = (video: HTMLVideoElement, hooks: SessionHooks) => () => void;

export type VideoSize = { width: number; height: number };
