---
"@delacour/warden": minor
---

- The desktop app `warden view` opens is now called **Warden** (`Warden.app` on macOS, was `warden viewer.app`).
- New `warden desktop`: opens the Warden app's dashboard, every device lease on this machine, live (a claim or release anywhere shows within a second, anything else within 10 s), with New iOS / Android session, View and Release (it asks first for a lease the dashboard didn't take). On macOS, opening `Warden.app` with no device window up opens the dashboard too. `--install` copies `Warden.app` into `~/Applications`; `warden view` then uses that copy while it matches the warden version.
- New `warden view --release`: closing the window also releases a lease on this Mac (before, only a host lease was released on close), like `warden release`: a running perf session on the device is stopped and `WARDEN_RECLAIM` applies.
- `warden desktop` is macOS only for now. It writes `~/.warden/desktop.json` (and `warden view` does when it is missing or stale) so the app can find the CLI when it is opened from Finder or the Dock.
