import { type RefObject, useEffect, useState } from "react";
import type { StartSession, StreamError, StreamStatus, VideoSize } from "./stream-session.ts";

/**
 * Run a stream session (the kind's `start`) into `videoRef` while `enabled`, and report status,
 * picture size and the last error. Turning `enabled` off closes the stream.
 */
export function useVideoSession(
	videoRef: RefObject<HTMLVideoElement | null>,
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
		if (!video || !enabled) return;
		const onSize = () => {
			if (video.videoWidth > 0 && video.videoHeight > 0) {
				setSize({ width: video.videoWidth, height: video.videoHeight });
			}
		};
		video.addEventListener("loadedmetadata", onSize);
		video.addEventListener("resize", onSize);
		const stop = start(video, { onStatus: setStatus, onError: setError });
		return () => {
			video.removeEventListener("loadedmetadata", onSize);
			video.removeEventListener("resize", onSize);
			stop();
		};
	}, [videoRef, enabled, start]);

	return { status, size, error };
}
