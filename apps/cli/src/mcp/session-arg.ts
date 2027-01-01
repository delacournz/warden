/**
 * The tool argument `warden hook mcp-session` puts the calling Claude Code session's id in. Reserved: the server
 * takes it out before a tool runs, it is in no tool's schema, and no reply echoes it. No imports, so the hook, which
 * runs on every call, stays light.
 */
export const SESSION_ARG = "_warden_session";
