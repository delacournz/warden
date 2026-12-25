---
"@delacour/warden": patch
---

- `warden dev logs` and the MCP `dev_sessions` / `metro_logs` tools find a `warden dev --host` session; `dev_sessions` names its host.
- `warden dev --host` records Metro's output when run with `--json` or without a terminal.
- `warden dev logs --udid` also takes a session's lease id. When a `--host` device has the same id as one on this Mac, the id means this Mac's session.
