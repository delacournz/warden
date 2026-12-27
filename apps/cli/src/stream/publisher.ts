import { dirname, join } from "node:path";
import type { Result } from "@delacour/warden-types/result";
import { ICE_SERVERS_ENV, type IceServer, type StreamIceMode } from "./ice";

/** The publisher binary, staged beside `warden-simd` (`native/dist`, the platform package's `bin/`, `$WARDEN_HOME/simd/<version>/`). */
export const STREAM_BINARY = "warden-stream";
/** A file that overrides the lookup (a source build: `crates/warden-stream/target/release/warden-stream`). */
export const STREAM_PATH_ENV = "WARDEN_STREAM_PATH";

export type PublisherLocation = { path: string; source: "WARDEN_STREAM_PATH" | "helper" };
export type PublisherError = { code: "UNSUPPORTED"; message: string };

const FIX = `fetch it with \`warden doctor --fetch-helper\` (it ships beside warden-simd), or set ${STREAM_PATH_ENV}=/path/to/${STREAM_BINARY}`;

/**
 * Find `warden-stream`: `WARDEN_STREAM_PATH` (a set value that names nothing is an error, never a fall-through), then
 * beside the iOS helper `helper()` finds. Neither → `UNSUPPORTED` with the fix.
 */
export function locateStreamPublisher(input: {
	env: Readonly<Record<string, string | undefined>>;
	/** the located `warden-simd`, if any */
	helper: () => string | undefined;
	exists: (path: string) => boolean;
}): Result<PublisherLocation, PublisherError> {
	const fail = (message: string): Result<PublisherLocation, PublisherError> => ({
		success: false,
		error: { code: "UNSUPPORTED", message },
	});
	const explicit = input.env[STREAM_PATH_ENV];
	if (explicit) {
		return input.exists(explicit)
			? { success: true, data: { path: explicit, source: "WARDEN_STREAM_PATH" } }
			: fail(`${STREAM_PATH_ENV}=${explicit} does not exist; ${FIX}`);
	}
	const helper = input.helper();
	if (helper !== undefined) {
		const beside = join(dirname(helper), STREAM_BINARY);
		if (input.exists(beside)) return { success: true, data: { path: beside, source: "helper" } };
		return fail(`no ${STREAM_BINARY} beside ${helper}; ${FIX}`);
	}
	return fail(`no ${STREAM_BINARY} (and no warden-simd to find it beside); ${FIX}`);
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
