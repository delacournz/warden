---
"@delacour/warden": patch
---

- `warden claim --host auto` (and `claim ios` on Linux and WSL2) repeated with the same `--idempotency-key` goes back to the runner that holds its lease. It could pick another runner and lease a second device.
- `claim ios` setting up a runner: the enroll command it prints names your server (`--api`) when that is not the default, so the code works there. The wait says why a runner cannot be used yet (paused, offline, at capacity) and stops at once when your session has expired.
- `claim ios --count 2` with no runner no longer offers a hosted simulator, which is rented one at a time.
