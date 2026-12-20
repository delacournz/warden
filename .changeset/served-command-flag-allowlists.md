---
"@delacour/warden": minor
---

- A host (ssh grant or relay) now serves each command with a per-command flag allow-list: a flag not on the list, a repeated flag, or a value outside its rule exits 2 with `refused: …`. `claim` over a host takes the platform, `--json`, `--idempotency-key`, `--ttl`, `--label`, `--profile`, `--runtime`, `--count`, `--max`, `--wait` / `--no-wait` and `--priority` only.
- `--ttl` on `claim` and `port claim` over a host is clamped to the new host env var `WARDEN_REMOTE_TTL_MAX` (default `10m`), and never below `60s`.
- `perf report`, `perf query`, `perf diff` and `warden host fetch … perf` over a host read only sessions on a device the caller leases there; `perf ls` over a host lists devices only (`--devices`).
- Commands that arrive through the relay uplink always run with `WARDEN_CAPACITY=on`.
