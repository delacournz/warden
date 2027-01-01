---
"@delacour/warden": minor
---

- `device.perf` works in a spec on a host's device (`warden e2e --host`): the host records the session, budgets apply as they do locally, and the report and traces are copied to your machine when the spec calls `stop`.
- `warden run --host` and `warden batch --host` set `WARDEN_HOST_LEASE`, the device's lease id on the host (`WARDEN_HOST_LEASE_<i>` per device in a `run` with several).
