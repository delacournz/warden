---
"@delacour/warden": minor
---

- `warden ui logs`, `ui exceptions`, `ui network log`, `ui logpoint hits` and `warden dev logs`, and the MCP tools `app_console`, `app_exceptions`, `app_network`, `logpoint_hits` and `metro_logs`, print credentials as `[redacted]`: key / token / cookie headers, fields named like a credential (`password`, `access_token`, `apiKey`, …), `Bearer` / `Basic` credentials and JWTs. Text filters run on the masked text. A `warden dev` session that is already running does this once it is restarted.
- `warden dev --json`, `warden dev` with stdout piped or in a file, and the same with `--host`, mask credentials in the Metro output they pass on, app logs included. On a terminal Metro's output is unchanged. An unfinished line shows after a short wait.
- `--show-secrets` on those commands prints the real values. The MCP tools have no such option.
- `console.jsonl` and `network.jsonl` of a dev session and of `ui logs start`, and the `native.log` that `ui logs` saves for a host's device, are written masked. `ui logs start --show-secrets` records real values.
- Masking also covers JSON inside a string, the error of a failed request, credentials in coloured text and in an exception's code frame, and leaves source locations such as `src/auth.ts:12:5`, errors such as `AuthApiError: Invalid login credentials` and flags such as `isAuthenticated: false` readable. A failed spec's `console.jsonl` and `network.jsonl` get the same.
- Masking goes by patterns: a secret under an ordinary name, or the bare value of a logpoint, still shows, and `app_eval` returns what it is asked for.
