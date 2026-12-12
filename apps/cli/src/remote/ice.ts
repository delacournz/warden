import { ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import type { IceError, ResolvedIce } from "../stream/ice";
import { authedApi } from "./session";

/** `auto` gives warden cloud this long before it streams with STUN alone; `turn` waits longer, then fails. */
const AUTO_TIMEOUT_MS = 2_500;
const TURN_TIMEOUT_MS = 10_000;
/** The servers' lifetime asked for (the API's maximum). A stream that outlives it keeps its allocation, new ones fail. */
const ICE_TTL_S = 600;

const TURN_LOGGED_OUT =
	"--ice turn needs warden login (warden cloud): run warden login (or set WARDEN_TOKEN), or use --ice auto / lan, or bring your own TURN servers with --ice-servers / WARDEN_STREAM_ICE_SERVERS";

export type CloudIceDeps = { timeoutMs?: number };

function usage(message: string): Result<never, IceError> {
	return { success: false, error: { code: "USAGE", message } };
}

/**
 * Warden cloud's TURN servers (`POST /v1/rtc/ice`) added to the stream's ICE policy. `turn` (from `--ice turn`) must
 * get them: logged out, refused or slow is an error. `auto` tries when logged in and quietly keeps STUN alone when it
 * can't (an API without the route, no TURN key, offline). `lan` never calls out. The servers carry credentials:
 * they go only into the returned value, which the caller hands to the viewer and the stream on stdin.
 */
export async function withCloudIce(
	ctx: CommandContext,
	ice: ResolvedIce,
	deps: CloudIceDeps = {}
): Promise<Result<ResolvedIce, IceError>> {
	if (ice.mode === "lan") return ok(ice);
	const required = ice.mode === "turn";
	const authed = authedApi(ctx);
	if (!authed.success) return required ? usage(TURN_LOGGED_OUT) : ok(ice);
	const timeoutMs = deps.timeoutMs ?? (required ? TURN_TIMEOUT_MS : AUTO_TIMEOUT_MS);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), timeoutMs);
	});
	const answer = await Promise.race([authed.data.api.iceServers(ICE_TTL_S), timeout]);
	clearTimeout(timer);
	if (answer === "timeout") {
		return required ? usage(`--ice turn: warden cloud did not answer within ${timeoutMs / 1000} s`) : ok(ice);
	}
	if (!answer.success) {
		return required ? usage(`--ice turn: warden cloud has no TURN servers for you (${answer.error.message})`) : ok(ice);
	}
	return ok({ ...ice, servers: [...ice.servers, ...answer.data.iceServers], cloudTurn: true });
}
