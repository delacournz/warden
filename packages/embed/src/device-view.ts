import type { DisplayOrientation } from "./geometry";
import type { Platform } from "./input-frame";
import type { AccessUnit, EmbedErrorCode } from "./protocol";

/** The tool a model calls to show a device, and the ones only the view calls. */
export const DEVICE_VIEW_TOOL = "device_view";
export const VIEW_TOOLS = {
	list: "device_list",
	open: "device_open",
	frames: "device_frames",
	input: "device_input",
	close: "device_close",
} as const;

/**
 * What `device_view` hands the view. `device` names one leased device; `list` is for a session with none or several,
 * and its token only lists. `token` is the view's whole authority: every call it makes carries one.
 */
export type ViewStart =
	| { kind: "device"; token: string; name: string; platform: Platform; message: string }
	| { kind: "list"; token: string; message: string };

/** One device `device_list` offers, with the token that opens it. */
export type ViewChoice = { token: string; name: string; platform: Platform };
export type ListReply = { devices: ViewChoice[] };

/**
 * Why a view opens. `mount`: it was just drawn, and yields to a viewer that came after its `device_view` call.
 * `resume`: it lost its stream, and takes it back only if nobody else had it since. `take`: the user asked for it here.
 */
export const OPEN_REASONS = ["mount", "resume", "take"] as const;
export type OpenReason = (typeof OPEN_REASONS)[number];

export type OpenReply =
	| {
			state: "open";
			sessionId: string;
			name: string;
			platform: Platform;
			/** device points, the space input frames are in */
			screen: { width: number; height: number };
	  }
	| { state: "superseded" };

/** Where a reply carries its pictures: `meta` keeps them out of a model's sight, `structured` is for a host that drops `_meta`. */
export const FRAME_CARRIERS = ["meta", "structured"] as const;
export type FrameCarrier = (typeof FRAME_CARRIERS)[number];
/** The result `_meta` key of `FramePictures`. */
export const PICTURES_META = "warden/pictures";

export type FramePictures = { kind: "units"; units: AccessUnit[] } | { kind: "still"; mime: "image/png"; data: string };

export type FramesReply =
	/**
	 * `count`: how many pictures the carrier holds, so a view can tell a host that dropped them from a still screen.
	 * `drawn` (iPhone; looked at more often while the view says `turned`): which way the app in front draws itself. A
	 * portrait-only app stays portrait on a turned phone, and iOS takes touches in the app's space, not the phone's.
	 */
	| { state: "live"; count: number; dropped: number; pictures?: FramePictures; drawn?: DisplayOrientation }
	| { state: "superseded" }
	| { state: "lease_gone"; reason: "released" | "expired" }
	| { state: "failed"; message: string };

export type InputReply = { refused: { type: string; message: string }[] };

/** `VIEW_EXPIRED`: this server does not know the token, so only a new `device_view` call helps. */
export type ViewErrorCode = EmbedErrorCode | "VIEW_EXPIRED" | "TOO_LARGE" | "INTERNAL";
export type ViewError = { code: ViewErrorCode; message: string; hint?: string };
