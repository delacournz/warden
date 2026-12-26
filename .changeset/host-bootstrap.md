---
"@delacour/warden": minor
---

- `warden host bootstrap [--cache <dir>] [--json]` sets up a freshly provisioned cloud runner with nobody at it: it reads a single-use enrollment code from stdin, imports cached goldens, enrolls and keeps the uplink running with capacity limits on. Hidden from `--help`; macOS only for now.
- The uplink LaunchAgent now keeps `WARDEN_CAPACITY` and `WARDEN_CAPACITY_HEADROOM_GB` from the shell that installs it.
