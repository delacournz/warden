import { SESSION_ARG } from "../mcp/session-arg";
import type { HookResult } from "./claude-pretool";
import { isRecord, stringField } from "./json";

/** Tools of an MCP server named `warden`, added by hand (`mcp__warden__…`) or by a plugin (`mcp__plugin_<name>_warden__…`). */
export const MCP_SESSION_MATCHER = "^mcp__(plugin_.+_)?warden__.*$";

const WARDEN_TOOL = new RegExp(MCP_SESSION_MATCHER);

/**
 * PreToolUse on warden's MCP tools: adds the calling session's id to the tool input, always over whatever the model
 * put there. Claude Code sends an MCP server no session id, and the one in the server's env is stale after `/clear`.
 * It carries no `permissionDecision`, so whether the call is allowed, asked about or denied is decided as without the
 * hook. `updatedInput` replaces the whole input, so every field is repeated. Anything unexpected: silent, exit 0.
 */
export function mcpSessionHook(raw: unknown): HookResult {
	if (!isRecord(raw) || raw.hook_event_name !== "PreToolUse") return { exitCode: 0 };
	const sessionId = stringField(raw, "session_id");
	const tool = stringField(raw, "tool_name");
	const input = raw.tool_input ?? {};
	if (sessionId === undefined || tool === undefined || !WARDEN_TOOL.test(tool) || !isRecord(input)) {
		return { exitCode: 0 };
	}
	const hookSpecificOutput = { hookEventName: "PreToolUse", updatedInput: { ...input, [SESSION_ARG]: sessionId } };
	return { exitCode: 0, stdout: JSON.stringify({ hookSpecificOutput }) };
}
