import type { DeviceConditions } from "../../../core/api/conditions.types.ts";
import { parseConditions } from "../../tools/conditions.ts";
import type { ScreenshotChunk } from "./screenshot.ts";

/**
 * The lines a `warden` window gets from Rust (`warden_subscribe`): the publisher's signalling and stats
 * (`crates/warden-stream/AGENTS.md`), plus `__device-stream`'s own `screen`, `stays-running`,
 * `shutdown-deletes`, `input-error`
 * and `screenshot`.
 */
export type PeerState = "new" | "connecting" | "connected" | "disconnected" | "failed" | "closed";
export type CandidatePath = "host" | "srflx" | "prflx" | "relay";
export type CandidateNetwork = "loopback" | "lan" | "tailnet" | "public";

export type PublisherStats = {
	fps: number;
	bitrate: number;
	rttMs?: number;
	path?: CandidatePath;
	network?: CandidateNetwork;
};

export type Inbound =
	| { t: "offer"; sdp: string }
	| { t: "candidate"; candidate: string; sdpMid?: string; sdpMLineIndex?: number }
	| { t: "end-of-candidates" }
	| { t: "state"; state: PeerState }
	| ({ t: "stats" } & PublisherStats)
	| { t: "screen"; width: number; height: number }
	/** Shut down would leave the device on, and why; never sent by an older warden, so absent says nothing */
	| { t: "stays-running"; reason: string }
	/** Shut down would also delete the simulator; absent says nothing, as above */
	| { t: "shutdown-deletes" }
	| { t: "input-error"; type: string; message: string }
	| ScreenshotChunk
	| { t: "conditions"; conditions: DeviceConditions }
	| { t: "error"; code: string; message: string };

/** What the window sends back to the publisher. */
export type Outbound =
	| { t: "answer"; sdp: string }
	| { t: "candidate"; candidate: string; sdpMid?: string; sdpMLineIndex?: number }
	| { t: "end-of-candidates" }
	| { t: "close" };

const STATES: ReadonlySet<string> = new Set(["new", "connecting", "connected", "disconnected", "failed", "closed"]);
const PATHS: ReadonlySet<string> = new Set(["host", "srflx", "prflx", "relay"]);
const NETWORKS: ReadonlySet<string> = new Set(["loopback", "lan", "tailnet", "public"]);

const str = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function stats(o: Record<string, unknown>): Inbound | undefined {
	if (!num(o.fps) || !num(o.bitrate)) return undefined;
	return {
		t: "stats",
		fps: o.fps,
		bitrate: o.bitrate,
		...(num(o.rttMs) ? { rttMs: o.rttMs } : {}),
		...(str(o.path) && PATHS.has(o.path) ? { path: o.path as CandidatePath } : {}),
		...(str(o.network) && NETWORKS.has(o.network) ? { network: o.network as CandidateNetwork } : {}),
	};
}

type Reader = (o: Record<string, unknown>) => Inbound | undefined;

const candidate: Reader = (o) =>
	str(o.candidate)
		? {
				t: "candidate",
				candidate: o.candidate,
				...(str(o.sdpMid) ? { sdpMid: o.sdpMid } : {}),
				...(num(o.sdpMLineIndex) ? { sdpMLineIndex: o.sdpMLineIndex } : {}),
			}
		: undefined;

const READERS: Readonly<Record<string, Reader>> = {
	offer: (o) => (str(o.sdp) ? { t: "offer", sdp: o.sdp } : undefined),
	candidate,
	"end-of-candidates": () => ({ t: "end-of-candidates" }),
	state: (o) => (str(o.state) && STATES.has(o.state) ? { t: "state", state: o.state as PeerState } : undefined),
	stats,
	screen: (o) =>
		num(o.width) && num(o.height) && o.width > 0 && o.height > 0
			? { t: "screen", width: o.width, height: o.height }
			: undefined,
	"stays-running": (o) => (str(o.reason) && o.reason ? { t: "stays-running", reason: o.reason } : undefined),
	"shutdown-deletes": () => ({ t: "shutdown-deletes" }),
	"input-error": (o) =>
		str(o.type) && str(o.message) ? { t: "input-error", type: o.type, message: o.message } : undefined,
	screenshot: (o) => {
		if (!str(o.id)) return undefined;
		if (str(o.error)) return { t: "screenshot", id: o.id, error: o.error };
		return num(o.seq) && typeof o.last === "boolean" && str(o.data)
			? { t: "screenshot", id: o.id, seq: o.seq, last: o.last, data: o.data }
			: undefined;
	},
	conditions: (o) => {
		const conditions = parseConditions(o);
		return conditions ? { t: "conditions", conditions } : undefined;
	},
	error: (o) => (str(o.message) ? { t: "error", code: str(o.code) ? o.code : "ERROR", message: o.message } : undefined),
};

/** One line as the window uses it; `undefined` for a line it has no use for (`keyframe-request`, a bad shape). */
export function parseInbound(value: unknown): Inbound | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const o = value as Record<string, unknown>;
	const read = str(o.t) && Object.hasOwn(READERS, o.t) ? READERS[o.t] : undefined;
	return read?.(o);
}

/**
 * WebKit's host candidate is an mDNS name (`<uuid>.local`). It is never sent: the publisher's checks then pair with
 * the peer-reflexive address, and mDNS never crosses a subnet or a tailnet anyway (SSV-0: an 8 s connect with it).
 */
export function isMdnsCandidate(candidate: string): boolean {
	const address = candidate.split(" ")[4];
	return address?.endsWith(".local") ?? false;
}
