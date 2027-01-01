import type { Owner } from "@delacour/warden-core/types";
import type { AccessUnit, EmbedErrorCode } from "@delacour/warden-embed/protocol";
import type { AsyncResult } from "@delacour/warden-types/result";

export type EmbedError = { code: EmbedErrorCode; message: string };

/** A lease `open` accepts from the same owner. */
export type ViewableLease = { leaseId: string; platform: "ios" | "android"; udid: string; name: string };

export type OpenRequest = {
	leaseId: string;
	/** the view that asked, for the record only: a second open always supersedes the first, whoever asked */
	viewerId: string;
	/** the agent session asking. Only its own leases open; undefined (a host that names no session) opens none */
	owner: Owner | undefined;
	/** also open a live lease a user's shell on this Mac holds: borrowed, so never extended. An agent's or CI's never */
	force?: boolean;
	/** refuse every input frame */
	watch?: boolean;
	/** frame rate cap, 1-60 (default 60) */
	fps?: number;
	/** the picture's long side in pixels, 160-8192 or 0 = the device's own (default 1280) */
	maxEdge?: number;
	/** bits/s, 100 000-20 000 000 (default 4 000 000) */
	bitrate?: number;
};

export type Opened = {
	sessionId: string;
	leaseId: string;
	platform: "ios" | "android";
	name: string;
	/** device points: the space input frames are in, not the picture's pixels */
	screen: { width: number; height: number };
	watch: boolean;
};

export type FramesRequest = {
	sessionId: string;
	/** the last seq the viewer has; 0 = start on the newest key */
	since: number;
	/** how long to wait for a first unit (long poll) */
	waitMs: number;
	/** how long to go on collecting once there is one */
	batchMs: number;
	/** most base64 characters of unit data in one batch; a single bigger unit still goes alone */
	maxBytes: number;
};

/** Everything but `live` is final: the device stream is over and the viewer must not reopen by itself. */
export type FrameBatch =
	/** `dropped`: units the viewer missed before these, which then start on a key */
	| { state: "live"; units: AccessUnit[]; dropped: number }
	| { state: "superseded" }
	| { state: "lease_gone"; reason: "released" | "expired" }
	| { state: "failed"; message: string };

export type InputRefusal = { type: string; message: string };

/**
 * Live device streams for a view inside another app, one per lease: the newest `open` wins, in this process or any other
 * on the same `WARDEN_HOME`, and the one before it answers `superseded`. A session nobody asks for frames ends by
 * itself. Calling `frames` heartbeats the lease unless it is borrowed; nothing else does.
 */
export type EmbedSessions = {
	list(owner: Owner | undefined): ViewableLease[];
	open(request: OpenRequest): AsyncResult<Opened, EmbedError>;
	frames(request: FramesRequest): AsyncResult<FrameBatch, EmbedError>;
	/** one input frame (`InputFrame` as JSON), applied in call order; `refused` lists what the device did not take */
	input(request: { sessionId: string; frame: string }): AsyncResult<{ refused: InputRefusal[] }, EmbedError>;
	/** ask the encoder for a keyframe (a decoder that lost its place) */
	keyframe(sessionId: string): AsyncResult<void, EmbedError>;
	close(sessionId: string): AsyncResult<void, EmbedError>;
	/** close every session, those still opening too; no `open` works after it */
	closeAll(): Promise<void>;
};
