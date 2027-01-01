import type { Size } from "@delacour/warden-embed/geometry";
import type { ReactNode } from "react";
import type { DeviceConditions } from "../../core/api/conditions.types.ts";
import type { ViewerInfo } from "../../core/api/device.api.ts";
import type { DeviceApi, LiveInput } from "../interaction/device-actions.ts";
import type { Answers } from "../tools/answers.ts";
import type { DeviceStream } from "./use-device-stream.ts";

/**
 * What the core window needs from its session kind, recomputed every render by the kind's hook.
 * `stream.status` already folds in the kind's own states (`expired`, `stopped`). `device` is the
 * request transport the actions fall back to, `live` the frame transport when the kind has one
 * (see `interaction/transport.ts`). Functions must be stable across renders.
 */
export type SessionUi = {
	stream: DeviceStream;
	device: DeviceApi;
	live?: LiveInput;
	liveReady: boolean;
	deviceScreen: () => Promise<Size>;
	lowBalance: boolean;
	onTopUp: () => void;
	/** The close button and Cmd/Ctrl+W: the kind decides whether to ask first. */
	requestClose: () => void;
	/** The close prompt is up (or closing): clicks and keys are for the prompt, never the device. */
	closing: boolean;
	/**
	 * A line of connection detail (the `warden` kind: fps, round trip, bitrate, path) shown in the status tooltip in
	 * the titlebar, off the picture; null for none.
	 */
	statusDetail: string | null;
	/** The kind's overlays on the screen, above the stream state and below the notice. */
	overlays: ReactNode;
	/** The device's last `conditions` line (Tools panel); null until one arrives or for a kind without them. */
	conditions: DeviceConditions | null;
	/** The device stream refused a condition frame (its warden predates them). */
	conditionsRefused: boolean;
	/** Every `conditions` line as it arrives (`conditions` keeps only the last one rendered); null for a kind without. */
	answers: Answers | null;
	/** Ask where to save a screen recording and write it; the path, or null when cancelled. Absent: no Record. */
	saveRecording?: (bytes: Uint8Array, name: string) => Promise<string | null>;
};

export type SessionArgs<I extends ViewerInfo> = { info: I; showNotice: (text: string) => void };

/** A kind's session hook. Pass the same function for the window's lifetime. */
export type UseSessionUi<I extends ViewerInfo> = (args: SessionArgs<I>) => SessionUi;
