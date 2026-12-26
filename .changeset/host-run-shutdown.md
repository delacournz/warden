---
"@delacour/warden": minor
---

- `warden run --host` and `warden batch --host` shut the devices down on the host once the command (every job) succeeds, as `warden e2e --host` does; before, they stayed booted there. A failure, Ctrl-C and CI still leave them up. `--no-shutdown` keeps them running for the next run. Without `--host` nothing changes.
