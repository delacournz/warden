---
"@delacour/warden": minor
---

- `warden mcp` drives the screen: new `ui_snapshot`, `ui_find`, `ui_open`, `ui_press`, `ui_fill`, `ui_scroll`, `ui_wait` and `ui_close` tools run the matching `warden ui` verb with `--json` and return its envelope, with the same lease rules, refs and error codes. `claim: true` claims a device when the agent holds none; `ui_close` with `release: true` frees it.
- The published `@delacour/warden` package carries `mcpName` (`io.github.delacournz/warden`) for the MCP Registry.
