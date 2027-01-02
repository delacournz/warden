---
"@delacour/warden": patch
---

- `warden host ls` shows where a Warden Mac is (`MAC`, such as `booting` or `draining`) and, once it is stopping, the time it has left (`ENDS IN`). `--json` rows of Warden Macs carry `state` and `endsAt`.
