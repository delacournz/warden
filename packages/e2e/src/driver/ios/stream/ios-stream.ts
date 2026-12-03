import type { DriverResult } from "../../driver.types";
import { driverError } from "../../errors";
import type { StreamService } from "../../remote/remote-server";

/** What the stream ops need of a `warden-simd` client (`SimdClient` fits): one request by op name. */
export type SimdRequester = {
	request(op: string, params?: Record<string, unknown>): DriverResult<unknown>;
};

/** A helper built before `stream.*` answers the dispatcher's `E_BAD_REQUEST unknown op "…"`. */
function outdated<T>(result: Awaited<DriverResult<T>>, op: string): Awaited<DriverResult<T>> {
	if (result.success || result.error.code !== "E_BAD_REQUEST" || !result.error.message.includes("unknown op")) {
		return result;
	}
	return {
		success: false,
		error: driverError(
			"E_UNSUPPORTED",
			`this warden-simd predates \`${op}\`: restart the helper (warden ui close --udid <udid>) or rebuild it (native:build)`,
			{ detail: { reason: "helper_outdated" } }
		),
	};
}

/**
 * `stream.*` of an iOS simulator through its `warden-simd` (`stream.start{fps, bitrate, maxEdge, keepaliveMs, path}` →
 * `{path, width, height, fps, bitrate, framing}`, `stream.keyframe`, `stream.stats`, `stream.stop` → `{stopped}`), the
 * same `StreamService` shape as Android's `androidStreamService`. The stream belongs to the helper's device session,
 * not to this client: closing the client leaves it running, so a caller always ends it with `stop()`.
 */
export function iosStreamService(simd: SimdRequester): StreamService {
	const call = async (op: string, params?: Record<string, unknown>) => outdated(await simd.request(op, params), op);
	return {
		start: (params) => call("stream.start", params),
		keyframe: () => call("stream.keyframe"),
		stats: () => call("stream.stats"),
		stop: () => call("stream.stop"),
	};
}
