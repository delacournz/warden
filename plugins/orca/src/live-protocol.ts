import type { DisplayOrientation, Size } from "@delacour/warden-embed/geometry";
import type { InputFrame, Platform } from "@delacour/warden-embed/input-frame";
import type { AccessUnit } from "@delacour/warden-embed/protocol";
import type { Result } from "@delacour/warden-types/result";
import type { DeviceInput } from "./protocol";

/** What a live view in the panel and the worker say to each other, beside `protocol.ts`. */

export const LIVE = {
	open: "live.open",
	hold: "live.hold",
	input: "live.input",
	ask: "live.ask",
	close: "live.close",
	/** Asks for a device on offer; answered with whether this page has it. */
	take: "live.take",
} as const;

/** The panel names its view, so pictures that arrive before the answer to `open` are known to be its own. */
export type LiveOpenInput = DeviceInput & { viewId: string };
/** A device started here that is up while Device Hub holds its input. */
export type LiveOffer = DeviceInput & { name: string };
/** Posted to every open page with a `LiveOffer`; one that is on screen in that workspace may `take` it. */
export const OFFER_EVENT = "live.offer";
export type LiveInput = { viewId: string; frames: InputFrame[] };
/** `keyframe`: the player lost its place. `shape`: the picture changed size, so the app may have turned. */
export type LiveAskInput = { viewId: string; what: "keyframe" | "shape" };

/** `screen`: the upright device's points. */
export type LiveDevice = { name: string; platform: Platform; screen: Size };
export type LiveError = {
	/** `update-needed`: the installed warden cannot stream this lease; Orca's tab still can show the device. */
	code: "not-leased-here" | "unsupported" | "update-needed" | "failed";
	message: string;
};
export type LiveOpenResult = Result<LiveDevice, LiveError>;

export type LiveEnd =
	| { kind: "superseded" }
	| { kind: "lease-over"; reason: "released" | "expired" }
	| { kind: "failed"; message: string }
	/** The worker does not know the view: it was closed, or the worker is a new one. */
	| { kind: "closed" };
/**
 * The answer to `hold`, which a visible view asks again and again: at once when the stream ends, else after a few
 * seconds. A view that stops asking is over, and so is one whose page Orca closed.
 */
export type LiveHold = { kind: "live" } | LiveEnd;

/** A unit too big for one post comes as `of` parts, in order. */
export type UnitPart = AccessUnit & { part?: number; of?: number };
export type FramesPost = {
	viewId: string;
	units: UnitPart[];
	/** Which way an iPhone's app in front draws itself, when that was just read. */
	drawn?: DisplayOrientation;
	/** Why the device did not take an input. */
	refused?: string;
};
/** Posted to the one page that shows the view. */
export const FRAMES_EVENT = "live.frames";
