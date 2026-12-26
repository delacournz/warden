---
"@delacour/warden": patch
---

- `warden ui logs --grep` on a host's device searches whole lines, not their first 200 characters. `--json` `lines` are whole; the printed ones are cut around the match.
- `--since` also limits Android crash lines (the host needs this version too); they were shown from the start of your lease.
