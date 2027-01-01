import type { CapacityReason } from "@delacour/warden-core/claim-errors";
import type { MemoryPressure } from "@delacour/warden-core/host";
import type { WaitReason } from "@delacour/warden-core/queue";

/**
 * The relay wire protocol (`warden host serve --uplink` ⇄ warden-api ⇄ `warden __relay-dial`). One WebSocket per
 * host uplink carries many channels; one WebSocket per laptop dial carries one. Each channel is exactly what one
 * ssh session to `__host-serve` would be: a command line, stdin, stdout, stderr, an exit code.
 *
 * - Text frames are control (`RelayControl`, JSON). `ch` is set on the uplink, absent on a dial (one channel).
 * - Binary frames are data: byte 0 the stream (`STREAM`), bytes 1–4 the channel (big-endian uint32, 0 on a dial),
 *   the rest the bytes.
 *
 * Proto 2 adds three uplink control frames: `hello` (host → relay, first frame), `stat` (host → relay, every
 * `STAT_INTERVAL_MS` ± `STAT_JITTER`) and `policy` (relay → host, on connect and on change), and `org` on
 * `open.owner`. A host that never sends `hello` is proto 1. `relay-frames.golden.json` holds one example of every
 * frame, plus frames that must be refused; warden-api copies it verbatim.
 *
 * A tailnet-only runner (cap `direct`) is dialled over Tailscale, not through the relay. Its uplink then carries only
 * the say-so: the host reports its address (`direct-ready`), asks about each dial's ticket (`direct-check`) and gets
 * `direct-grant` or `direct-deny`; the relay may end a granted dial (`direct-end`), and the host reports how each one
 * went (`direct-closed`). `id` is the host's own number for a dial, never reused on one uplink.
 */

/** the protocol version a `hello` announces */
export const RELAY_PROTO = 2;

/** what a proto 2 host can do; a `hello` may list caps this build does not know, and they are kept */
export const HOST_CAPS = ["stat", "policy"] as const;
export type HostCap = (typeof HOST_CAPS)[number];

/**
 * A host that can serve laptops straight over its tailnet lists this in `hello.caps`. The relay sends `direct-*`
 * frames and `policy.network` only to such a host. Not in {@link HOST_CAPS}: only an uplink that can listen lists it.
 */
export const DIRECT_CAP = "direct";

/**
 * A runner that updates itself lists this in `hello.caps`. The relay sends `policy.autoUpdate` and `update-now` only to
 * such a host. The host answers with `update-state` only once a `policy` carried `autoUpdate`: that relay knows the frame.
 */
export const UPDATE_CAP = "update";

/**
 * A runner that answers "how are you now" lists this in `hello.caps`. The relay sends `check-now` only to such a host,
 * which measures afresh, sends what it found (`stat`, and `direct-ready` when it changed) and then `checked`.
 */
export const CHECK_CAP = "check";

/**
 * A Mac that keeps golden simulators lists this in `hello.caps`. The relay sends `golden-list` and `golden-build` only to
 * such a host, which sends `golden-state` only once a `golden-list` came on this uplink: that relay knows the frame.
 */
export const GOLDEN_CAP = "golden";

/** Limits both ends hold to. Exported only: later phases enforce them. */
export const RELAY_LIMITS = {
	/** largest frame, text or binary, in bytes (1 MiB) */
	maxFrameBytes: 1024 * 1024,
	/** words in an `open.cmd` */
	maxCmdWords: 64,
	/** UTF-8 bytes across all `open.cmd` words (16 KiB) */
	maxCmdBytes: 16 * 1024,
	/** open channels on one host uplink */
	maxChannelsPerHost: 32,
	/** open channels per dialling user */
	maxChannelsPerUser: 8,
} as const;

/** a host sends `stat` this often … */
export const STAT_INTERVAL_MS = 15_000;
/** … give or take this share of the interval, at random, so hosts do not report in step */
export const STAT_JITTER = 0.2;
/** the relay marks a host offline after this many intervals with no `stat` (or when the socket closes) */
export const STAT_MISSED_OFFLINE = 4;

/**
 * WebSocket close codes the relay sends that mean "don't come back" (`uplink.ts` stops redialling on any of them):
 * the token was refused (4401) or revoked (4403), another uplink for this host took over (4409: the newest wins,
 * so two never fight), or the hosted session ended (4410).
 */
export const RELAY_CLOSE = {
	tokenRefused: 4401,
	tokenRevoked: 4403,
	replaced: 4409,
	sessionEnded: 4410,
} as const;
export type RelayCloseCode = (typeof RELAY_CLOSE)[keyof typeof RELAY_CLOSE];

export const STREAM = { stdin: 0, stdout: 1, stderr: 2 } as const;
export type Stream = (typeof STREAM)[keyof typeof STREAM];

/**
 * Who the relay says the laptop is (from the user's API session, never from the laptop): opaque ids the relay
 * sets. `org` is optional only because a proto 1 relay never sends it; a decoder never invents one. A user with no
 * org gets the key left out, never `null`: `"org": null` refuses the whole frame (`open.org-null` in the golden file).
 */
export type RelayOwner = { machineId: string; user: string; org?: string };

/** `warden capacity`'s memory pressure, or `unknown` when it could not be read */
export type StatPressure = MemoryPressure | "unknown";

/** Most devices one `stat` lists; a host with more lists the first ones and its counts stay whole. */
export const STAT_DEVICES_MAX = 64;

/** What kind of session holds a device: a member through warden, someone's own ssh, or one on the runner itself. */
export const STAT_HOLDERS = ["member", "ssh", "agent", "user", "ci"] as const;
export type StatHolder = (typeof STAT_HOLDERS)[number];

export const STAT_DEVICE_STATES = ["booted", "booting"] as const;
export type StatDeviceState = (typeof STAT_DEVICE_STATES)[number];

const STAT_MODEL = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STAT_MODEL_MAX = 40;
const STAT_OS = /^\d{1,3}(?:\.\d{1,3}){0,2}$/;

/** A hardware model a `stat` may carry: a slug such as `iphone-17-pro`, at most 40 characters. */
export function isStatModel(value: string): boolean {
	return value.length <= STAT_MODEL_MAX && STAT_MODEL.test(value);
}

const STAT_USER = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** A warden user id a `stat` may carry: a lower-case UUID, so never a name or an email address. */
export function isStatUser(value: string): boolean {
	return STAT_USER.test(value);
}

/** An OS version a `stat` may carry: `26.5` (iOS) or `35` (Android's API level). */
export function isStatOs(value: string): boolean {
	return STAT_OS.test(value);
}

/**
 * One running simulator or emulator: what it is, what kind of session holds it and, for a member's, whose. No device
 * name or id, person's name, label, path or lease id.
 */
export type StatDevice = {
	platform: "ios" | "android";
	/** the hardware it simulates; null = not a known model (an emulator's own name is never sent) */
	model: string | null;
	os: string | null;
	state: StatDeviceState;
	/** `since` in epoch ms by the host's clock; `user` = the member's warden user id; null = nothing holds it */
	held: { by: StatHolder; since: number; user?: string } | null;
};

/**
 * What a host reports every `STAT_INTERVAL_MS`: the `warden capacity --json` figures plus a queue summary.
 * Counts, enums and device models only: there is no place for user names, labels, paths, pids, udids, device names or
 * lease ids. A member holding a device is their opaque warden user id, which warden-api shows to owners and admins only.
 */
export type RelayStat = {
	t: "stat";
	/** `WARDEN_CAPACITY=on` on the host: the budget gates claims */
	enforced: boolean;
	/** `totalMemGb` to one decimal; core counts are integers */
	host: { totalMemGb: number; perfCores: number; effCores: number };
	/** `memMb` an integer, `cpu` = perfCores × 0.6 (fractional), `maxUnits` an integer or null for no cap */
	budget: { memMb: number; cpu: number; maxUnits: number | null };
	/** `memMb` an integer, `units` the cpu units booted (fractional with cost overrides), `booted` per platform */
	usage: { memMb: number; units: number; ios: { booted: number }; android: { booted: number } };
	pressure: StatPressure;
	/** per platform, what one more boot would run out of now; null = it fits */
	blocked: { ios: CapacityReason | null; android: CapacityReason | null };
	/** claims waiting (`warden queue`), and how many per reason; a reason with no claims is left out, a reason this build does not know is dropped whatever its value */
	queue: { depth: number; byReason: Partial<Record<WaitReason, number>> };
	/** what the host measures in use, 0–100; null until it has a reading */
	measured: { memUsedPct: number | null; cpuUsedPct: number | null };
	/** a count of active owners on the host, an integer ≥ 0 */
	activeOwners: number;
	/** simulators and emulators that members hold here, what `policy.maxDevices` counts; left out by a warden before this key */
	memberDevices?: number;
	/** the simulators and emulators running now, at most `STAT_DEVICES_MAX`; left out by a warden before this key */
	devices?: StatDevice[];
};

/** What the relay lets a host run. null = no limit. */
export type RelayPolicy = {
	t: "policy";
	/** device count cap, an integer ≥ 0 */
	maxDevices: number | null;
	/** share of host memory, 0–100 */
	maxMemPct: number | null;
	/** share of host cpu, 0–100 */
	maxCpuPct: number | null;
	/** a claim is refused while another owner holds a lease on this host */
	exclusive: boolean;
	/** `tailnet` = laptops connect over Tailscale only; left out = through the relay */
	network?: "tailnet";
	/** install new releases when idle; left out = this relay does not manage updates */
	autoUpdate?: boolean;
};

/**
 * Where a runner's own update stands: `waiting` = a newer version is there and the runner is in use; `off-on-host` =
 * turned off on the Mac itself, which the web app cannot override.
 */
export const UPDATE_STATES = ["current", "waiting", "installing", "failed", "unsupported", "off-on-host"] as const;
export type UpdateState = (typeof UPDATE_STATES)[number];

/** Why an update failed or cannot be done. Fixed words: never a path, a URL or a command's output. */
export const UPDATE_REASONS = [
	"registry-unreachable",
	"integrity",
	"preflight",
	"install",
	"not-writable",
	"install-kind",
	"rolled-back",
] as const;
export type UpdateReason = (typeof UPDATE_REASONS)[number];

/** relay → host: update as soon as the commands and devices in use end. It names no version: the host picks it. */
export type UpdateNow = { t: "update-now" };
/** host → relay: on connect and on change. `latest` = the newest version it knows of for its channel, null = none yet */
export type UpdateStateFrame = {
	t: "update-state";
	state: UpdateState;
	latest: string | null;
	reason: UpdateReason | null;
};

/** relay → host: measure and report now, not at the next beat. `id` is the relay's own number for the question. */
export type CheckNow = { t: "check-now"; id: number };
/**
 * host → relay: everything the `check-now` with this `id` asked for has been sent. `fresh` is false when part of it could
 * not be read just now, so the relay holds what was known before: the last figures, or the last address.
 */
export type Checked = { t: "checked"; id: number; fresh: boolean };

/** relay → host: say which goldens there are now, and again as this uplink's own builds move on. Others need asking again */
export type GoldenList = { t: "golden-list" };
/** relay → host: build this model's golden, unless it is there. A profile slug and nothing else: the host decides how */
export type GoldenBuild = { t: "golden-build"; profile: string };

/** `waiting` = asked for, and another one is being built first. */
export const GOLDEN_STATES = ["waiting", "creating", "created", "failed"] as const;
export type GoldenBuildState = (typeof GOLDEN_STATES)[number];
/** Why a build failed. Fixed words: never a path or a command's output. */
export const GOLDEN_REASONS = ["unsupported", "disk-full", "timeout", "build"] as const;
export type GoldenReason = (typeof GOLDEN_REASONS)[number];
/** Most goldens, and most models, one `golden-state` lists; a host with more lists the first ones. */
export const GOLDEN_LIST_MAX = 128;

export type HostGolden = { profile: string; state: GoldenBuildState; reason: GoldenReason | null };
/** A model the host can build: `name` is Apple's (`iPhone 17 Pro`), `os` the iOS version it would get. */
export type HostGoldenModel = { profile: string; name: string; os: string };
/** host → relay: every golden it has, builds or failed to build, and every model it can build */
export type GoldenState = { t: "golden-state"; goldens: HostGolden[]; models: HostGoldenModel[] };

/** host → relay: where laptops reach this host on its tailnet; null = Tailscale is down */
export type DirectReady = { t: "direct-ready"; addr: string | null };
/** host → relay: may the laptop holding `ticket` run `word` (the command's first word)? `ticket` is a secret */
export type DirectCheck = { t: "direct-check"; id: number; ticket: string; word: string };
/** relay → host: yes, as this owner (`org` always set) */
export type DirectGrant = { t: "direct-grant"; id: number; owner: Required<RelayOwner> };
/** relay → host: no; `message` = why, for the person who dialled (an older relay sends none) */
export type DirectDeny = { t: "direct-deny"; id: number; code: RelayErrorCode; message?: string };
/** relay → host: end a granted dial (access removed, paused, signed out) */
export type DirectEnd = { t: "direct-end"; id: number; code: RelayErrorCode };
/** host → relay: a granted dial is over; `exitCode` null = it was ended before the command finished */
export type DirectClosed = {
	t: "direct-closed";
	id: number;
	durationMs: number;
	bytesToHost: number;
	bytesToLaptop: number;
	exitCode: number | null;
};
export type RelayDirect = DirectReady | DirectCheck | DirectGrant | DirectDeny | DirectEnd | DirectClosed;

/** A host's first frame on a proto 2 uplink. */
export type RelayHello = {
	t: "hello";
	/** an integer ≥ 2 */
	proto: number;
	/** the host's warden version */
	version: string;
	os: string;
	arch: string;
	/** `HOST_CAPS`, and any this build does not know */
	caps: string[];
};

/**
 * Relay failures a dial can get instead of an exit code. `HOST_PAUSED` (an organization admin paused the runner) and
 * `HOST_ACCESS_REMOVED` (the member's access to the runner was removed while connected) were added within proto 2
 * before its first release; `HOST_DIRECT_ONLY` (the runner takes connections over its tailnet only, so the relay
 * refuses to carry the dial) with the `direct` cap. A client meeting a code it does not know treats the frame as a generic relay failure
 * with the relay's message.
 */
export const RELAY_ERROR_CODES = [
	"HOST_OFFLINE",
	"HOST_PAUSED",
	"HOST_EXPIRED",
	"HOST_UNKNOWN",
	"HOST_AUTH",
	"HOST_ACCESS_REMOVED",
	"HOST_DIRECT_ONLY",
	"RELAY",
] as const;
export type RelayErrorCode = (typeof RELAY_ERROR_CODES)[number];

export type RelayControl =
	/** dial: laptop → relay (no `ch`, no `owner`); uplink: relay → host, with both */
	| { t: "open"; ch?: number; cmd: string[]; owner?: RelayOwner }
	/** stdin closed */
	| { t: "eof"; ch?: number }
	/** the command ended (host → relay → laptop) */
	| { t: "exit"; ch?: number; code: number }
	/** relay → laptop: the channel could not run */
	| { t: "error"; code: RelayErrorCode; message: string }
	/**
	 * relay → laptop (no `ch`) or relay → host: `send: false` = stop sending data frames on that channel, the peer is
	 * behind; `send: true` = carry on. Added within proto 2: an end that does not know it ignores it, and the relay still
	 * ends a channel whose receiver falls too far behind.
	 */
	| { t: "flow"; ch?: number; send: boolean }
	/** host → relay, first frame (proto 2) */
	| RelayHello
	/** host → relay, every `STAT_INTERVAL_MS` (proto 2) */
	| RelayStat
	/** relay → host, on connect and on change (proto 2) */
	| RelayPolicy
	/** both ways on the uplink of a host with the `direct` cap */
	| RelayDirect
	/** on the uplink of a host with the `update` cap */
	| UpdateNow
	| UpdateStateFrame
	/** on the uplink of a host with the `check` cap */
	| CheckNow
	| Checked
	/** on the uplink of a host with the `golden` cap */
	| GoldenList
	| GoldenBuild
	| GoldenState;

const TAILNET_ADDR = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):([1-9]\d{0,4})$/;
const DIRECT_TICKET = /^wdt_[A-Za-z0-9_-]{43}$/;
const DIRECT_WORD = /^\S{1,64}$/;
const UPDATE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const UPDATE_VERSION_MAX = 64;

/** A version an `update-state` may carry: `1.2.3` or `1.2.3-alpha.4`, at most 64 characters. */
export function isUpdateVersion(value: string): boolean {
	return value.length <= UPDATE_VERSION_MAX && UPDATE_VERSION.test(value);
}

/** `<ip>:<port>` with an IPv4 address in Tailscale's range (`100.64.0.0/10`), written plainly: no name, URL or zero padding. */
export function isTailnetAddr(value: string): boolean {
	const m = TAILNET_ADDR.exec(value);
	if (m === null) return false;
	const octets = m.slice(1, 4);
	if (octets.some((o) => String(Number(o)) !== o || Number(o) > 255)) return false;
	const second = Number(m[1]);
	return second >= 64 && second <= 127 && Number(m[4]) <= 65_535;
}

const MODEL_NAME = /^(?:iPhone|iPad)(?: [A-Za-z0-9 ().-]{1,56})?$/;

/** A model name a `golden-state` may carry: `iPad Pro 11-inch (M5)`. Letters, digits, spaces and `().-`, so never a path, a URL or a command. */
export function isModelName(value: string): boolean {
	return MODEL_NAME.test(value);
}

const HEADER = 5;

export function encodeData(stream: Stream, ch: number, payload: Uint8Array): Uint8Array {
	const frame = new Uint8Array(HEADER + payload.length);
	frame[0] = stream;
	new DataView(frame.buffer).setUint32(1, ch);
	frame.set(payload, HEADER);
	return frame;
}

function isStream(n: number): n is Stream {
	return n === STREAM.stdin || n === STREAM.stdout || n === STREAM.stderr;
}

/**
 * `payload` as data frames of at most `maxBytes` (a receiver takes {@link RELAY_LIMITS}`.maxFrameBytes`): stdio is a
 * byte stream, so where it is cut does not matter, and a pipe read late hands over chunks of several MB.
 */
export function dataFrames(stream: Stream, ch: number, payload: Uint8Array, maxBytes: number): Uint8Array[] {
	const room = maxBytes - HEADER;
	if (payload.length <= room) return [encodeData(stream, ch, payload)];
	const frames: Uint8Array[] = [];
	for (let at = 0; at < payload.length; at += room) {
		frames.push(encodeData(stream, ch, payload.subarray(at, at + room)));
	}
	return frames;
}

export function decodeData(frame: Uint8Array): { stream: Stream; ch: number; payload: Uint8Array } | undefined {
	if (frame.length < HEADER) return undefined;
	const stream = frame[0] ?? -1;
	if (!isStream(stream)) return undefined;
	const ch = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1);
	return { stream, ch, payload: frame.subarray(HEADER) };
}

function isErrorCode(code: unknown): code is RelayErrorCode {
	return RELAY_ERROR_CODES.some((c) => c === code);
}

function field(o: object, key: string): unknown {
	return Reflect.get(o, key);
}

function channel(o: object): { ch?: number } | undefined {
	const ch = field(o, "ch");
	if (ch === undefined) return {};
	return typeof ch === "number" && Number.isInteger(ch) && ch >= 0 ? { ch } : undefined;
}

function owner(o: object): { owner?: RelayOwner } | undefined {
	const value = field(o, "owner");
	if (value === undefined) return {};
	if (typeof value !== "object" || value === null) return undefined;
	const machineId = field(value, "machineId");
	const user = field(value, "user");
	const org = field(value, "org");
	if (typeof machineId !== "string" || typeof user !== "string") return undefined;
	if (org === undefined) return { owner: { machineId, user } };
	return typeof org === "string" ? { owner: { machineId, user, org } } : undefined;
}

function decodeOpen(o: object): RelayControl | undefined {
	const cmd = field(o, "cmd");
	if (!Array.isArray(cmd) || !cmd.every((w): w is string => typeof w === "string")) return undefined;
	const ch = channel(o);
	const who = owner(o);
	return ch && who ? { t: "open", ...ch, cmd, ...who } : undefined;
}

function decodeError(o: object): RelayControl | undefined {
	const code = field(o, "code");
	const message = field(o, "message");
	if (!isErrorCode(code) || typeof message !== "string") return undefined;
	return { t: "error", code, message };
}

function isObject(v: unknown): v is object {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** an object field, or undefined */
function obj(o: object, key: string): object | undefined {
	const v = field(o, key);
	return isObject(v) ? v : undefined;
}

/** a finite number ≥ 0 */
function amount(o: object, key: string): number | undefined {
	const v = field(o, key);
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** an integer ≥ 0 */
function count(o: object, key: string): number | undefined {
	const v = amount(o, key);
	return v !== undefined && Number.isInteger(v) ? v : undefined;
}

/** a percentage 0–100 */
function pct(o: object, key: string): number | undefined {
	const v = amount(o, key);
	return v !== undefined && v <= 100 ? v : undefined;
}

/** `read(o, key)`, or null when the field is null; undefined (refuse) when it is missing or bad */
function orNull(
	o: object,
	key: string,
	read: (o: object, key: string) => number | undefined
): number | null | undefined {
	return field(o, key) === null ? null : read(o, key);
}

function bool(o: object, key: string): boolean | undefined {
	const v = field(o, key);
	return typeof v === "boolean" ? v : undefined;
}

function str(o: object, key: string): string | undefined {
	const v = field(o, key);
	return typeof v === "string" ? v : undefined;
}

/** Record keys typed against core's unions, so a reason added there fails typecheck here until it is listed. */
const PRESSURES: Record<StatPressure, true> = { normal: true, warn: true, critical: true, unknown: true };
const CAPACITY_REASONS: Record<CapacityReason, true> = {
	"ram-budget": true,
	"cpu-budget": true,
	"memory-pressure": true,
	"host-load": true,
};
const WAIT_REASONS: Record<WaitReason, true> = {
	"behind-earlier": true,
	...CAPACITY_REASONS,
	"device-limit": true,
	"requester-limit": true,
	"waiting-for-device": true,
};

function isPressure(v: unknown): v is StatPressure {
	return typeof v === "string" && Object.hasOwn(PRESSURES, v);
}

function isCapacityReason(v: unknown): v is CapacityReason {
	return typeof v === "string" && Object.hasOwn(CAPACITY_REASONS, v);
}

function isWaitReason(v: string): v is WaitReason {
	return Object.hasOwn(WAIT_REASONS, v);
}

function blockReason(o: object, key: string): CapacityReason | null | undefined {
	const v = field(o, key);
	if (v === null) return null;
	return isCapacityReason(v) ? v : undefined;
}

function decodeHello(o: object): RelayHello | undefined {
	const proto = count(o, "proto");
	const version = str(o, "version");
	const os = str(o, "os");
	const arch = str(o, "arch");
	const caps = field(o, "caps");
	if (proto === undefined || proto < RELAY_PROTO) return undefined;
	if (version === undefined || os === undefined || arch === undefined) return undefined;
	if (!Array.isArray(caps) || !caps.every((c): c is string => typeof c === "string")) return undefined;
	return { t: "hello", proto, version, os, arch, caps: [...caps] };
}

function decodeByReason(o: object): Partial<Record<WaitReason, number>> | undefined {
	const out: Partial<Record<WaitReason, number>> = {};
	for (const key of Object.keys(o)) {
		if (!isWaitReason(key)) continue;
		const n = count(o, key);
		if (n === undefined) return undefined;
		out[key] = n;
	}
	return out;
}

function decodeStatHost(o: object): RelayStat["host"] | undefined {
	const totalMemGb = amount(o, "totalMemGb");
	const perfCores = count(o, "perfCores");
	const effCores = count(o, "effCores");
	if (totalMemGb === undefined || perfCores === undefined || effCores === undefined) return undefined;
	return { totalMemGb, perfCores, effCores };
}

function decodeStatBudget(o: object): RelayStat["budget"] | undefined {
	const memMb = count(o, "memMb");
	const cpu = amount(o, "cpu");
	const maxUnits = orNull(o, "maxUnits", count);
	if (memMb === undefined || cpu === undefined || maxUnits === undefined) return undefined;
	return { memMb, cpu, maxUnits };
}

function booted(o: object, key: string): { booted: number } | undefined {
	const p = obj(o, key);
	const n = p && count(p, "booted");
	return n === undefined ? undefined : { booted: n };
}

function decodeStatUsage(o: object): RelayStat["usage"] | undefined {
	const memMb = count(o, "memMb");
	const units = amount(o, "units");
	const ios = booted(o, "ios");
	const android = booted(o, "android");
	if (memMb === undefined || units === undefined || !ios || !android) return undefined;
	return { memMb, units, ios, android };
}

function decodeStatQueue(o: object): RelayStat["queue"] | undefined {
	const depth = count(o, "depth");
	const reasons = obj(o, "byReason");
	const byReason = reasons && decodeByReason(reasons);
	return depth === undefined || !byReason ? undefined : { depth, byReason };
}

function oneOf<T extends string>(values: readonly T[], v: unknown): T | undefined {
	return values.find((value) => value === v);
}

/** a string `ok` accepts, or null; anything else is undefined */
function textOrNull(o: object, key: string, ok: (value: string) => boolean): string | null | undefined {
	if (field(o, key) === null) return null;
	const v = str(o, key);
	return v !== undefined && ok(v) ? v : undefined;
}

function decodeHeld(o: object): StatDevice["held"] | undefined {
	if (field(o, "held") === null) return null;
	const heldO = obj(o, "held");
	const by = heldO && oneOf(STAT_HOLDERS, field(heldO, "by"));
	const since = heldO && count(heldO, "since");
	if (!heldO || by === undefined || since === undefined) return undefined;
	if (!("user" in heldO)) return { by, since };
	const user = str(heldO, "user");
	return user !== undefined && isStatUser(user) ? { by, since, user } : undefined;
}

function decodeStatDevice(o: unknown): StatDevice | undefined {
	if (!isObject(o)) return undefined;
	const platform = oneOf(["ios", "android"] as const, field(o, "platform"));
	const model = textOrNull(o, "model", isStatModel);
	const os = textOrNull(o, "os", isStatOs);
	const state = oneOf(STAT_DEVICE_STATES, field(o, "state"));
	const held = decodeHeld(o);
	if (platform === undefined || model === undefined || os === undefined) return undefined;
	if (state === undefined || held === undefined) return undefined;
	return { platform, model, os, state, held };
}

function decodeStatDevices(v: unknown): StatDevice[] | undefined {
	if (!Array.isArray(v) || v.length > STAT_DEVICES_MAX) return undefined;
	const out: StatDevice[] = [];
	for (const item of v) {
		const device = decodeStatDevice(item);
		if (device === undefined) return undefined;
		out.push(device);
	}
	return out;
}

function decodeStat(o: object): RelayStat | undefined {
	const enforced = bool(o, "enforced");
	const hostO = obj(o, "host");
	const budgetO = obj(o, "budget");
	const usageO = obj(o, "usage");
	const blockedO = obj(o, "blocked");
	const queueO = obj(o, "queue");
	const measuredO = obj(o, "measured");
	const pressure = field(o, "pressure");
	const activeOwners = count(o, "activeOwners");
	const memberDevices = count(o, "memberDevices");
	if (memberDevices === undefined && "memberDevices" in o) return undefined;
	const devices = decodeStatDevices(field(o, "devices"));
	if (devices === undefined && "devices" in o) return undefined;
	if (enforced === undefined || activeOwners === undefined || !isPressure(pressure)) return undefined;
	if (!hostO || !budgetO || !usageO || !blockedO || !queueO || !measuredO) return undefined;
	const host = decodeStatHost(hostO);
	const budget = decodeStatBudget(budgetO);
	const usage = decodeStatUsage(usageO);
	const queue = decodeStatQueue(queueO);
	const ios = blockReason(blockedO, "ios");
	const android = blockReason(blockedO, "android");
	const memUsedPct = orNull(measuredO, "memUsedPct", pct);
	const cpuUsedPct = orNull(measuredO, "cpuUsedPct", pct);
	if (!host || !budget || !usage || !queue || ios === undefined || android === undefined) return undefined;
	if (memUsedPct === undefined || cpuUsedPct === undefined) return undefined;
	return {
		t: "stat",
		enforced,
		host,
		budget,
		usage,
		pressure,
		blocked: { ios, android },
		queue,
		measured: { memUsedPct, cpuUsedPct },
		activeOwners,
		...(memberDevices === undefined ? {} : { memberDevices }),
		...(devices === undefined ? {} : { devices }),
	};
}

function decodePolicy(o: object): RelayPolicy | undefined {
	const maxDevices = orNull(o, "maxDevices", count);
	const maxMemPct = orNull(o, "maxMemPct", pct);
	const maxCpuPct = orNull(o, "maxCpuPct", pct);
	const exclusive = bool(o, "exclusive");
	if (maxDevices === undefined || maxMemPct === undefined || maxCpuPct === undefined || exclusive === undefined) {
		return undefined;
	}
	const network = field(o, "network");
	if (network !== undefined && network !== "tailnet") return undefined;
	const autoUpdate = field(o, "autoUpdate");
	if (autoUpdate !== undefined && typeof autoUpdate !== "boolean") return undefined;
	return {
		t: "policy",
		maxDevices,
		maxMemPct,
		maxCpuPct,
		exclusive,
		...(network === undefined ? {} : { network }),
		...(autoUpdate === undefined ? {} : { autoUpdate }),
	};
}

function decodeUpdateState(o: object): UpdateStateFrame | undefined {
	const state = UPDATE_STATES.find((s) => s === field(o, "state"));
	const latest = field(o, "latest");
	const rawReason = field(o, "reason");
	const reason = rawReason === null ? null : UPDATE_REASONS.find((r) => r === rawReason);
	if (state === undefined || reason === undefined) return undefined;
	if (latest !== null && !(typeof latest === "string" && isUpdateVersion(latest))) return undefined;
	return { t: "update-state", state, latest, reason };
}

/** Every item of the list at `key` through `decode`; one bad item, or too many, refuses the list */
function decodeList<T>(o: object, key: string, decode: (item: object) => T | undefined): T[] | undefined {
	const items = field(o, key);
	if (!Array.isArray(items) || items.length > GOLDEN_LIST_MAX) return undefined;
	const out: T[] = [];
	for (const item of items) {
		const decoded = isObject(item) ? decode(item) : undefined;
		if (decoded === undefined) return undefined;
		out.push(decoded);
	}
	return out;
}

/** a profile slug at `profile` */
function profileOf(o: object): string | undefined {
	const profile = str(o, "profile");
	return profile !== undefined && isStatModel(profile) ? profile : undefined;
}

function decodeHostGolden(o: object): HostGolden | undefined {
	const profile = profileOf(o);
	const state = oneOf(GOLDEN_STATES, field(o, "state"));
	const reason = field(o, "reason") === null ? null : oneOf(GOLDEN_REASONS, field(o, "reason"));
	if (profile === undefined || state === undefined || reason === undefined) return undefined;
	return (state === "failed") === (reason !== null) ? { profile, state, reason } : undefined;
}

function decodeGoldenModel(o: object): HostGoldenModel | undefined {
	const profile = profileOf(o);
	const name = str(o, "name");
	const os = str(o, "os");
	if (profile === undefined || name === undefined || os === undefined) return undefined;
	return isModelName(name) && isStatOs(os) ? { profile, name, os } : undefined;
}

function decodeGolden(t: unknown, o: object): GoldenList | GoldenBuild | GoldenState | undefined {
	if (t === "golden-list") return { t };
	if (t === "golden-build") {
		const profile = profileOf(o);
		return profile === undefined ? undefined : { t, profile };
	}
	if (t !== "golden-state") return undefined;
	const goldens = decodeList(o, "goldens", decodeHostGolden);
	const models = decodeList(o, "models", decodeGoldenModel);
	return goldens && models ? { t, goldens, models } : undefined;
}

function decodeDirectReady(o: object): DirectReady | undefined {
	const addr = field(o, "addr");
	if (addr === null) return { t: "direct-ready", addr };
	return typeof addr === "string" && isTailnetAddr(addr) ? { t: "direct-ready", addr } : undefined;
}

function decodeDirectCheck(o: object): DirectCheck | undefined {
	const id = count(o, "id");
	const ticket = str(o, "ticket");
	const word = str(o, "word");
	if (id === undefined || ticket === undefined || word === undefined) return undefined;
	return DIRECT_TICKET.test(ticket) && DIRECT_WORD.test(word) ? { t: "direct-check", id, ticket, word } : undefined;
}

function decodeDirectGrant(o: object): DirectGrant | undefined {
	const id = count(o, "id");
	const who = owner(o)?.owner;
	if (id === undefined || who?.org === undefined) return undefined;
	return { t: "direct-grant", id, owner: { machineId: who.machineId, user: who.user, org: who.org } };
}

function decodeDirectRefusal(o: object, t: "direct-deny" | "direct-end"): DirectDeny | DirectEnd | undefined {
	const id = count(o, "id");
	const code = field(o, "code");
	if (id === undefined || !isErrorCode(code)) return undefined;
	const message = field(o, "message");
	// a refusal stands whatever its message is: dropped, the laptop would wait out the deadline instead
	return t === "direct-deny" && typeof message === "string" && message !== ""
		? { t, id, code, message }
		: { t, id, code };
}

function decodeDirectClosed(o: object): DirectClosed | undefined {
	const id = count(o, "id");
	const durationMs = count(o, "durationMs");
	const bytesToHost = count(o, "bytesToHost");
	const bytesToLaptop = count(o, "bytesToLaptop");
	const exitCode = field(o, "exitCode");
	if (id === undefined || durationMs === undefined || bytesToHost === undefined || bytesToLaptop === undefined) {
		return undefined;
	}
	if (exitCode !== null && !(typeof exitCode === "number" && Number.isInteger(exitCode))) return undefined;
	return { t: "direct-closed", id, durationMs, bytesToHost, bytesToLaptop, exitCode };
}

function decodeDirect(t: unknown, o: object): RelayDirect | undefined {
	switch (t) {
		case "direct-ready":
			return decodeDirectReady(o);
		case "direct-check":
			return decodeDirectCheck(o);
		case "direct-grant":
			return decodeDirectGrant(o);
		case "direct-deny":
		case "direct-end":
			return decodeDirectRefusal(o, t);
		case "direct-closed":
			return decodeDirectClosed(o);
		default:
			return undefined;
	}
}

/** A control frame, or undefined for anything malformed or unknown. */
export function decodeControl(text: string): RelayControl | undefined {
	let o: unknown;
	try {
		o = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof o !== "object" || o === null || Array.isArray(o)) return undefined;
	const t = field(o, "t");
	if (t === "open") return decodeOpen(o);
	if (t === "hello") return decodeHello(o);
	if (t === "stat") return decodeStat(o);
	if (t === "policy") return decodePolicy(o);
	if (t === "error") return decodeError(o);
	if (t === "update-now") return { t };
	if (t === "update-state") return decodeUpdateState(o);
	if (t === "check-now") {
		const id = count(o, "id");
		return id === undefined ? undefined : { t, id };
	}
	if (t === "checked") {
		const id = count(o, "id");
		const fresh = bool(o, "fresh");
		return id === undefined || fresh === undefined ? undefined : { t, id, fresh };
	}
	if (typeof t === "string" && t.startsWith("direct-")) return decodeDirect(t, o);
	if (typeof t === "string" && t.startsWith("golden-")) return decodeGolden(t, o);
	const ch = channel(o);
	if (ch === undefined) return undefined;
	if (t === "eof") return { t, ...ch };
	const send = bool(o, "send");
	if (t === "flow" && send !== undefined) return { t, ...ch, send };
	const code = field(o, "code");
	if (t === "exit" && typeof code === "number" && Number.isInteger(code)) return { t, ...ch, code };
	return undefined;
}

const withCh = (ch: number | undefined): { ch?: number } => (ch === undefined ? {} : { ch });

/** Only the declared fields, in a fixed order, so a wider object passed in never leaks a key onto the wire. */
function wireShape(frame: RelayControl): RelayControl {
	switch (frame.t) {
		case "open": {
			const { owner: o } = frame;
			const owner: RelayOwner | undefined =
				o &&
				(o.org === undefined
					? { machineId: o.machineId, user: o.user }
					: { machineId: o.machineId, user: o.user, org: o.org });
			return { t: "open", ...withCh(frame.ch), cmd: [...frame.cmd], ...(owner ? { owner } : {}) };
		}
		case "eof":
			return { t: "eof", ...withCh(frame.ch) };
		case "flow":
			return { t: "flow", ...withCh(frame.ch), send: frame.send };
		case "exit":
			return { t: "exit", ...withCh(frame.ch), code: frame.code };
		case "error":
			return { t: "error", code: frame.code, message: frame.message };
		case "hello":
			return {
				t: "hello",
				proto: frame.proto,
				version: frame.version,
				os: frame.os,
				arch: frame.arch,
				caps: [...frame.caps],
			};
		case "stat": {
			const { host, budget, usage, blocked, queue, measured } = frame;
			const byReason: Partial<Record<WaitReason, number>> = {};
			for (const [key, n] of Object.entries(queue.byReason))
				if (isWaitReason(key) && n !== undefined) byReason[key] = n;
			return {
				t: "stat",
				enforced: frame.enforced,
				host: { totalMemGb: host.totalMemGb, perfCores: host.perfCores, effCores: host.effCores },
				budget: { memMb: budget.memMb, cpu: budget.cpu, maxUnits: budget.maxUnits },
				usage: {
					memMb: usage.memMb,
					units: usage.units,
					ios: { booted: usage.ios.booted },
					android: { booted: usage.android.booted },
				},
				pressure: frame.pressure,
				blocked: { ios: blocked.ios, android: blocked.android },
				queue: { depth: queue.depth, byReason },
				measured: { memUsedPct: measured.memUsedPct, cpuUsedPct: measured.cpuUsedPct },
				activeOwners: frame.activeOwners,
				...(frame.memberDevices === undefined ? {} : { memberDevices: frame.memberDevices }),
				...(frame.devices === undefined
					? {}
					: {
							devices: frame.devices.map(({ platform, model, os, state, held }) => ({
								platform,
								model,
								os,
								state,
								held:
									held === null
										? null
										: { by: held.by, since: held.since, ...(held.user === undefined ? {} : { user: held.user }) },
							})),
						}),
			};
		}
		case "policy":
			return {
				t: "policy",
				maxDevices: frame.maxDevices,
				maxMemPct: frame.maxMemPct,
				maxCpuPct: frame.maxCpuPct,
				exclusive: frame.exclusive,
				...(frame.network === undefined ? {} : { network: frame.network }),
				...(frame.autoUpdate === undefined ? {} : { autoUpdate: frame.autoUpdate }),
			};
		case "golden-list":
			return { t: "golden-list" };
		case "golden-build":
			return { t: "golden-build", profile: frame.profile };
		case "golden-state":
			return {
				t: "golden-state",
				goldens: frame.goldens.map(({ profile, state, reason }) => ({ profile, state, reason })),
				models: frame.models.map(({ profile, name, os }) => ({ profile, name, os })),
			};
		case "update-now":
			return { t: "update-now" };
		case "update-state":
			return { t: "update-state", state: frame.state, latest: frame.latest, reason: frame.reason };
		case "check-now":
			return { t: "check-now", id: frame.id };
		case "checked":
			return { t: "checked", id: frame.id, fresh: frame.fresh };
		case "direct-ready":
			return { t: "direct-ready", addr: frame.addr };
		case "direct-check":
			return { t: "direct-check", id: frame.id, ticket: frame.ticket, word: frame.word };
		case "direct-grant": {
			const { machineId, user, org } = frame.owner;
			return { t: "direct-grant", id: frame.id, owner: { machineId, user, org } };
		}
		case "direct-deny":
			return {
				t: "direct-deny",
				id: frame.id,
				code: frame.code,
				...(frame.message === undefined ? {} : { message: frame.message }),
			};
		case "direct-end":
			return { t: "direct-end", id: frame.id, code: frame.code };
		case "direct-closed":
			return {
				t: "direct-closed",
				id: frame.id,
				durationMs: frame.durationMs,
				bytesToHost: frame.bytesToHost,
				bytesToLaptop: frame.bytesToLaptop,
				exitCode: frame.exitCode,
			};
	}
}

/** A control frame as the JSON text it travels as; `decodeControl(encodeControl(f))` gives `f` back. */
export function encodeControl(frame: RelayControl): string {
	return JSON.stringify(wireShape(frame));
}
