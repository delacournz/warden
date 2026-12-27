---
"@delacour/warden": minor
---

- `warden mcp` knows which agent session is calling, even when several share one server process: each session drives only the devices it leased, and another session's is refused with `device_foreign`. Its leases match those claimed from the same session's shell.
- `dev_sessions` and the debugging tools (`app_*`, `metro_logs`, `logpoint_*`, `profile_*`, `devtools_*`) leave out a `warden dev` another agent session holds. One started in a terminal stays open to every agent.
- `warden install --claude` adds a hook, `warden hook mcp-session`, that puts the session's id in each warden MCP call, so the right owner is found after `/clear` too. It never allows or denies a call; a permission prompt shows the extra `_warden_session` argument. Run `warden install --claude` once to add it; `warden doctor` reports it when missing.
- Codex sessions own their leases without `WARDEN_SESSION_ID`: the id comes from `CODEX_SESSION_ID` / `CODEX_THREAD_ID` in the shell and from each MCP call's metadata.
