import { type RefObject, useEffect, useState } from "react";
import { watchPicture } from "./native/native-view.api.ts";
import type { PictureTarget, StartSession, StreamError, StreamStatus, VideoSize } from "./stream-session.ts";

type Opened = { target: PictureTarget; close: () => void };

function videoTarget(video: HTMLVideoElement, onSize: (size: VideoSize) => void): Opened {
	const measure = () => {
		if (video.videoWidth > 0 && video.videoHeight > 0) {
			onSize({ width: video.videoWidth, height: video.videoHeight });
		}
	};
	video.addEventListener("loadedmetadata", measure);
	video.addEventListener("resize", measure);
	return {
		target: { kind: "video", video },
		close: () => {
			video.removeEventListener("loadedmetadata", measure);
			video.removeEventListener("resize", measure);
		},
	};
}

function nativeTarget(onSize: (size: VideoSize) => void, onError: (error: StreamError) => void): Opened {
	const listeners = new Set<() => void>();
	let closed = false;
	watchPicture((size) => {
		if (closed) return;
		onSize(size);
		for (const showing of listeners) showing();
	}).catch((e: unknown) => {
		if (!closed) onError({ code: "NATIVE_VIEW", message: e instanceof Error ? e.message : String(e) });
	});
	return {
		target: {
			kind: "native",
			onShowing: (showing) => {
				listeners.add(showing);
				return () => listeners.delete(showing);
			},
		},
		close: () => {
			closed = true;
		},
	};
}

/**
 * Run a stream session (the kind's `start`) while `enabled`, into `videoRef` or, when `native`, the picture the app
 * draws under the page, and report status, picture size and the last error. Turning `enabled` off closes the stream.
 */
export function useVideoSession(
	videoRef: RefObject<HTMLVideoElement | null>,
	native: boolean,
	enabled: boolean,
	start: StartSession
): {
	status: StreamStatus;
	size: VideoSize | null;
	error: StreamError | null;
} {
	const [status, setStatus] = useState<StreamStatus>("connecting");
	const [size, setSize] = useState<VideoSize | null>(null);
	const [error, setError] = useState<StreamError | null>(null);

	useEffect(() => {
		const video = videoRef.current;
		if (!enabled || !(native || video)) return;
		const { target, close } = native || !video ? nativeTarget(setSize, setError) : videoTarget(video, setSize);
		const stop = start(target, { onStatus: setStatus, onError: setError });
		return () => {
			close();
			stop();
		};
	}, [videoRef, native, enabled, start]);

	return { status, size, error };
}
