---
"@delacour/warden": patch
---

- A host's served driver (`warden ui` / `warden e2e` on a host's device) checks the caller's lease before every op instead of only when the channel opens. Once the lease is released, expired or held by another owner, the op is answered `E_BAD_REQUEST` (`detail.reason` `lease_lost`), the channel ends and `__driver-serve` exits 2.
- A host's live stream (`warden view` of a host lease) stops with a `LEASE` error line, exit 2, within a second of the caller's lease ending.
- `warden --host <name> perf logs --follow` and `perf metrics` (`--watch` / `--duration`) end `LEASE_LOST` (exit 11) once the lease they were started with is gone.
- A perf session started with `warden --host <name> perf start` / `perf record` stops recording once the lease it was started on is released, expired or replaced: it takes no sample or log line after that, reads no frames or crash log, and ends with stop reason `device-released` and no report. `perf record` stops waiting then and exits `LEASE_LOST` (exit 11).
