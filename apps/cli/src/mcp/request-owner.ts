import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { isCi, SESSION_ENV } from "@delacour/warden-core/owner";
import { isRecord, stringField } from "../hooks/json";
import { SESSION_ARG } from "./session-arg";

export { SESSION_ARG } from "./session-arg";

type Env = Record<string, string | undefined>;

/**
 * Which agent session one MCP call comes from. `unidentified` = the host names no session (or CI, which outranks any
 * session id as it does in `detectOwner`): never treat it as "any session". Ownership is cooperative between agents of
 * one OS user, not a security boundary.
 */
export type RequestOwner = { kind: "session"; sessionId: string; cwd?: string } | { kind: "unidentified" };

/** The `_meta` key `liftSessionArg` moves `SESSION_ARG` to. */
export const SESSION_META = "warden/session";

/** Experimental server capability that asks Codex to send its sandbox state, which carries the session's cwd. */
export const CODEX_SANDBOX_STATE = "codex/sandbox-state";

/** Codex's `sandboxCwd` as a path. Codex calls the object opaque, so anything unexpected is simply no cwd. */
function sandboxCwd(meta: Record<string, unknown>): string | undefined {
	const state = meta[CODEX_SANDBOX_STATE];
	const uri = isRecord(state) ? stringField(state, "sandboxCwd") : undefined;
	if (uri === undefined || !uri.startsWith("file:")) return undefined;
	try {
		const path = fileURLToPath(uri);
		return isAbsolute(path) ? path : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The session a request's `_meta` names. Codex sets `sessionId` (the root session, shared by its subagents) and
 * `threadId` on a model's call, `threadId` alone on a view's. Claude Code sets neither: its id is the one warden's
 * hook put in the call. What the host set wins, as without the hook a model could write that argument itself.
 */
export function metaSession(meta: unknown): { sessionId?: string; cwd?: string } {
	if (!isRecord(meta)) return {};
	const sessionId = stringField(meta, "sessionId") ?? stringField(meta, "threadId") ?? stringField(meta, SESSION_META);
	const cwd = sandboxCwd(meta);
	return { ...(sessionId === undefined ? {} : { sessionId }), ...(cwd === undefined ? {} : { cwd }) };
}

/**
 * Who one MCP call is for: an explicit `WARDEN_SESSION_ID`, then the request's own session, then the session env the
 * server inherited. That env is last because it goes stale: after `/clear` Claude Code keeps the server running under a
 * new session id.
 */
export function requestOwner(env: Env, meta: unknown): RequestOwner {
	if (isCi(env)) return { kind: "unidentified" };
	const request = metaSession(meta);
	const inherited = SESSION_ENV.map((key) => env[key]).find((id) => id);
	const sessionId = env.WARDEN_SESSION_ID || request.sessionId || inherited;
	if (!sessionId) return { kind: "unidentified" };
	return { kind: "session", sessionId, ...(request.cwd === undefined ? {} : { cwd: request.cwd }) };
}

/** `env` for one call: a copy in which `detectOwner` finds the call's session, so concurrent calls never share one. */
export function envForOwner(env: Env, owner: RequestOwner): Env {
	return owner.kind === "session" ? { ...env, WARDEN_SESSION_ID: owner.sessionId } : { ...env };
}

/**
 * A `tools/call` message with `SESSION_ARG` moved from the tool's arguments to `_meta`; any other message as it is.
 * Done before the SDK validates the arguments, which would drop a key that no schema lists.
 */
export function liftSessionArg(message: unknown): unknown {
	if (!isRecord(message) || message.method !== "tools/call" || !isRecord(message.params)) return message;
	const { params } = message;
	if (!isRecord(params.arguments) || !(SESSION_ARG in params.arguments)) return message;
	const { [SESSION_ARG]: raw, ...args } = params.arguments;
	const meta = isRecord(params._meta) ? params._meta : undefined;
	const session = typeof raw === "string" && raw.length > 0 ? { [SESSION_META]: raw } : undefined;
	const lifted = meta === undefined && session === undefined ? {} : { _meta: { ...meta, ...session } };
	return { ...message, params: { ...params, arguments: args, ...lifted } };
}
