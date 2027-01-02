import { useRef } from "react";
import { demoDevice } from "./demo-device.ts";
import { usesNativeView } from "./native/uses-native-view.ts";
import type { StartSession } from "./stream-session.ts";
import { useDemoStream } from "./use-demo-stream.ts";
import { useVideoSession } from "./use-video-session.ts";

/** Dev builds only: `VITE_DEMO_DEVICE=iphone-17-pro-max` swaps the stream for a test pattern. */
const DEMO = import.meta.env.DEV ? demoDevice(import.meta.env.VITE_DEMO_DEVICE) : null;
const NATIVE = DEMO === null && usesNativeView(navigator.userAgent);
const DEMO_SIZE = DEMO ?? { width: 1, height: 1 };

/**
 * The device stream into a `<video>`, on the receiver the session kind passes as `start` (it must
 * be the same function for the window's lifetime). In demo mode a `<canvas>` gets a local test
 * pattern and nothing connects. `native` (Linux): the app draws the picture under the page, and an empty `<canvas>` of
 * its size stands in for it. Render the canvas for either, else the video.
 */
export function useDeviceStream(enabled: boolean, start: StartSession) {
	const videoRef = useRef<HTMLVideoElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const live = useVideoSession(videoRef, NATIVE, enabled && DEMO === null, start);
	const demo = useDemoStream(canvasRef, enabled && DEMO !== null, DEMO_SIZE);
	const stream = DEMO !== null ? { ...demo, noDecoder: 0 } : live;
	return { demo: DEMO !== null, native: NATIVE, videoRef, canvasRef, ...stream };
}

export type DeviceStream = ReturnType<typeof useDeviceStream>;
