---
"@delacour/warden": minor
---

- `warden run --host` and `warden batch --host` shut the devices down on the host once the command (every job) succeeds, as `warden e2e --host` does; before, they stayed booted there. A failure, Ctrl-C and CI still leave them up. An iOS simulator warden created is also deleted once shut down (ephemeral sims, the default), so an app or login one run leaves is gone for the next. `--no-shutdown` keeps the devices running, with their state, for the next run. Without `--host` nothing changes.
