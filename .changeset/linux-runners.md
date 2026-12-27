---
"@delacour/warden": minor
---

- A Linux machine can be a runner for Android emulators: `warden host bootstrap` keeps its uplink running with a systemd user unit, or a detached process where there is no user manager, and `warden host unenroll` stops it.
- A Linux runner reports its RAM and CPU use, so `maxMemPct` and `maxCpuPct` limits hold there.
- `warden doctor` and `warden host doctor` check `/dev/kvm` on Linux and name the fix.
