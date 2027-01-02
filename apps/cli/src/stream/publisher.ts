import { dirname, join } from "node:path";
import type { Result } from "@delacour/warden-types/result";
import { streamTarget } from "../npm/helper";
import { ICE_SERVERS_ENV, type IceServer, type StreamIceMode } from "./ice";

/** The publisher binary, staged beside `warden-simd` (`native/dist`, the platform package's `bin/`, `$WARDEN_HOME/simd/<version>/`). */
export const STREAM_BINARY = "warden-stream";
/** A file that overrides the lookup (a source build: `crates/warden-stream/target/release/warden-stream`). */
export const STREAM_PATH_ENV = "WARDEN_STREAM_PATH";

export type PublisherLocation = { path: string; source: "WARDEN_STREAM_PATH" | "helper" };
/** `platform`: no build for this machine, so there is nothing to fetch. `missing`: there is one, and it is not here. */
export type PublisherError = { code: "UNSUPPORTED"; reason: "platform" | "missing"; message: string };

export const LINUX_UNAVAILABLE = "live video is not available on a Linux host yet";

const FIX = `fetch it with \`warden doctor --fetch-helper\` (it ships beside warden-simd), or set ${STREAM_PATH_ENV}=/path/to/${STREAM_BINARY}`;

export type LocateStreamInput = {
	env: Readonly<Record<string, string | undefined>>;
	/** the located `warden-simd`, if any (not asked on Linux, which has none) */
	helper: () => string | undefined;
	exists: (path: string) => boolean;
	/** `process.platform` / `process.arch` of the machine that would publish; unset = a Mac */
	platform?: string;
	arch?: string;
	/** where a Linux publisher is looked for: beside the running `warden`, then `$WARDEN_HOME/simd/<version>/` */
	execPath?: string;
	wardenHome?: string;
	version?: string;
	realpath?: (path: string) => string;
};

function fail(reason: PublisherError["reason"], message: string): Result<PublisherLocation, PublisherError> {
	return { success: false, error: { code: "UNSUPPORTED", reason, message } };
}

function linuxCandidates(input: LocateStreamInput): string[] {
	if (streamTarget("linux", input.arch ?? "") === undefined) return [];
	const { execPath, wardenHome, version, realpath = (path: string) => path } = input;
	return [
		...(execPath !== undefined ? [join(dirname(realpath(execPath)), STREAM_BINARY)] : []),
		...(wardenHome !== undefined && version !== undefined ? [join(wardenHome, "simd", version, STREAM_BINARY)] : []),
	];
}

function locateOnLinux(input: LocateStreamInput): Result<PublisherLocation, PublisherError> {
	const path = linuxCandidates(input).find(input.exists);
	return path === undefined ? fail("platform", LINUX_UNAVAILABLE) : { success: true, data: { path, source: "helper" } };
}

/**
 * Find `warden-stream`: `WARDEN_STREAM_PATH` (a set value that names nothing is an error, never a fall-through), then
 * on a Mac beside the iOS helper `helper()` finds, on Linux beside `warden` or under `$WARDEN_HOME`. Neither →
 * `UNSUPPORTED`: on Linux there is nothing to fetch, so it says only that.
 */
export function locateStreamPublisher(input: LocateStreamInput): Result<PublisherLocation, PublisherError> {
	const explicit = input.env[STREAM_PATH_ENV];
	if (explicit) {
		if (input.exists(explicit)) return { success: true, data: { path: explicit, source: "WARDEN_STREAM_PATH" } };
		const unset = `${STREAM_PATH_ENV}=${explicit} does not exist`;
		return fail("missing", input.platform === "linux" ? unset : `${unset}; ${FIX}`);
	}
	if (input.platform === "linux") return locateOnLinux(input);
	const helper = input.helper();
	if (helper !== undefined) {
		const beside = join(dirname(helper), STREAM_BINARY);
		if (input.exists(beside)) return { success: true, data: { path: beside, source: "helper" } };
		return fail("missing", `no ${STREAM_BINARY} beside ${helper}; ${FIX}`);
	}
	return fail("missing", `no ${STREAM_BINARY} (and no warden-simd to find it beside); ${FIX}`);
}

/** `warden-stream`'s argv; `udpIp` = the one address its media may use. ICE servers never go here (argv is visible to `ps`): see `publisherEnv`. */
export function publisherArgv(binary: string, auSocket: string, mode: StreamIceMode, udpIp?: string): string[] {
	const bind = udpIp === undefined ? [] : ["--udp-addr", `${udpIp}:0`];
	return [binary, "--au-socket", auSocket, "--ice", mode, ...bind];
}

/** The publisher's environment: ours, with `WARDEN_STREAM_ICE_SERVERS` set to exactly the resolved servers (or removed). */
export function publisherEnv(
	env: Readonly<Record<string, string | undefined>>,
	servers: readonly IceServer[]
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && key !== ICE_SERVERS_ENV) out[key] = value;
	}
	if (servers.length > 0) out[ICE_SERVERS_ENV] = JSON.stringify(servers);
	return out;
}
