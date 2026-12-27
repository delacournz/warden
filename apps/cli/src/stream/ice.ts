import { ok, type Result } from "@delacour/warden-types/result";

/** `auto`: host candidates + Cloudflare's credential-free public STUN (+ any BYO servers); `lan`: host candidates only, no external call. */
export type IceMode = "auto" | "lan";

/** The stream's mode: `IceMode`, or `turn` = relayed pairs only (`warden-stream --ice turn`), which needs TURN servers. */
export type StreamIceMode = IceMode | "turn";

export type IceServer = { urls: string[]; username?: string; credential?: string };

export const ICE_ENV = "WARDEN_STREAM_ICE";
/** BYO TURN/STUN servers (JSON): read here, handed to `warden-stream` in its env, never argv, never logged */
export const ICE_SERVERS_ENV = "WARDEN_STREAM_ICE_SERVERS";

export const CLOUDFLARE_STUN: IceServer = { urls: ["stun:stun.cloudflare.com:3478"] };

export type IceError = { code: "USAGE"; message: string };

/** `cloudTurn`: `servers` holds warden cloud's TURN servers (`remote/ice.ts` `withCloudIce`). `tailnetOnly`: the runner takes no other path. */
export type ResolvedIce = { mode: StreamIceMode; servers: IceServer[]; cloudTurn?: true; tailnetOnly?: true };

const TURN_NEEDS_CLOUD =
	"--ice turn needs warden login (warden cloud); use --ice auto or lan, or bring your own TURN servers with --ice-servers / WARDEN_STREAM_ICE_SERVERS";

function usage(message: string): Result<never, IceError> {
	return { success: false, error: { code: "USAGE", message } };
}

function parseMode(value: string, from: string): Result<StreamIceMode, IceError> {
	if (value === "auto" || value === "lan" || value === "turn") return ok(value);
	return usage(`${from} must be auto, lan or turn, got ${JSON.stringify(value)}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toServer(raw: unknown): IceServer | undefined {
	if (!isRecord(raw)) return undefined;
	const urls = typeof raw.urls === "string" ? [raw.urls] : raw.urls;
	if (!Array.isArray(urls) || urls.length === 0 || !urls.every((u) => typeof u === "string" && u.length > 0)) {
		return undefined;
	}
	if (raw.username !== undefined && typeof raw.username !== "string") return undefined;
	if (raw.credential !== undefined && typeof raw.credential !== "string") return undefined;
	return {
		urls,
		...(typeof raw.username === "string" ? { username: raw.username } : {}),
		...(typeof raw.credential === "string" ? { credential: raw.credential } : {}),
	};
}

/** The `iceServers` array, or `{iceServers: [...]}`. Errors name the source, never the value (it holds credentials). */
export function parseIceServers(json: string, from: string): Result<IceServer[], IceError> {
	const bad = usage(
		`${from} is not an iceServers array ([{"urls": "turn:…", "username": "…", "credential": "…"}] or {"iceServers": [...]})`
	);
	let data: unknown;
	try {
		data = JSON.parse(json);
	} catch {
		return bad;
	}
	const list = isRecord(data) ? data.iceServers : data;
	if (!Array.isArray(list)) return bad;
	const servers: IceServer[] = [];
	for (const raw of list) {
		const server = toServer(raw);
		if (server === undefined) return bad;
		servers.push(server);
	}
	return ok(servers);
}

/**
 * The stream's ICE policy. Mode: `--ice` > `WARDEN_STREAM_ICE` > `warden.config.ts` `stream.ice` > `auto`; `turn` is
 * relay only and needs TURN servers: USAGE without any, unless `cloud` (a caller that fetches warden cloud's next).
 * Servers: `--ice-servers` > `WARDEN_STREAM_ICE_SERVERS` (an empty value is unset).
 */
export function resolveIce(input: {
	flag?: string;
	servers?: string;
	/** where `servers` came from, for error messages (default `--ice-servers`) */
	serversFrom?: string;
	env: Readonly<Record<string, string | undefined>>;
	config?: IceMode;
	/** the caller adds warden cloud TURN servers to `turn` (`warden view`); else `turn` needs servers given here */
	cloud?: true;
}): Result<ResolvedIce, IceError> {
	const envMode = input.env[ICE_ENV] || undefined;
	const mode =
		input.flag !== undefined
			? parseMode(input.flag, "--ice")
			: envMode !== undefined
				? parseMode(envMode, ICE_ENV)
				: ok(input.config ?? "auto");
	if (!mode.success) return mode;
	const envServers = input.env[ICE_SERVERS_ENV] || undefined;
	const servers =
		input.servers !== undefined
			? parseIceServers(input.servers, input.serversFrom ?? "--ice-servers")
			: envServers !== undefined
				? parseIceServers(envServers, ICE_SERVERS_ENV)
				: ok([]);
	if (!servers.success) return servers;
	if (mode.data === "turn" && servers.data.length === 0 && input.cloud !== true) return usage(TURN_NEEDS_CLOUD);
	return ok({ mode: mode.data, servers: servers.data });
}

/** The `iceServers` both ends use for `mode` (the viewer's peer gets the same list `warden-stream` builds). */
export function iceServersFor(mode: StreamIceMode, given: readonly IceServer[]): IceServer[] {
	return mode === "lan" ? [] : [CLOUDFLARE_STUN, ...given];
}
