---
"@delacour/warden": patch
---

- A failed spec's `console.jsonl` and `network.jsonl` no longer hold credentials: the values of `Authorization`, `Cookie`, `Set-Cookie` and other key / token / secret headers, of fields named like a credential (`password`, `access_token`, `client_secret`, `apiKey`, …) in request and response bodies, URLs and console lines, and `Bearer` / `Basic` credentials and JWTs are written as `[redacted]`. The files keep their shape, and a spec reading `device.devtools` still sees the real values.
- The e2e GitHub Action's `artifacts` input says that `batches` and `logs` hold app data from a failed spec, and how to keep it from being uploaded.
