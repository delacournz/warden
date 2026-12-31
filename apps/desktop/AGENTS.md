# Warden desktop

Tauri v2 desktop app **Warden** (`Warden.app`): one window per device (`warden view`) plus a sessions dashboard. Code and `src-tauri/src/*.rs` module docs are the reference.

- Two session kinds: `warden` (self-hosted) and `provider` (a hosted device from `claim --remote`, spawned by `apps/cli/src/remote/viewer.ts`). The `provider` contract (token, refresh, billing, close-stops-device) is in `src-tauri/src/provider/AGENTS.md`.
- The CLI implements the other side of the relay stdin/stdout contract (`session.rs`, `ipc.rs`): change both together.
- Closing a device window is the same for every kind (`modules/stream/use-close-prompt.tsx`): ask Keep running / Shut down device / Cancel, send `{"event":"close","release":boolean}`, close. The CLI acts on it (`apps/cli/src/commands/view.ts`); its close flags apply only when no answer came. When warden would leave the device on, `__device-stream` sends `{"t":"stays-running","reason"}` and the prompt offers Release device instead; when the shutdown also deletes the sim it sends `{"t":"shutdown-deletes"}` and the prompt warns (`close-copy.ts`). No line means unknown, not "will stop". A kind may skip the prompt only when there is nothing to keep or it cannot stop the device (`provider/close-intent.ts`).
- A device window opens beside the ones already open (`place.rs`), never on top: neither macOS nor Windows does that for us.
- `--host` is internal to the relay: never document it for users or call it from the CLI. `launch.rs` picks host / relay / dashboard (`--dashboard`, or no args on a non-piped stdin: Finder, Dock).
- Dashboard (window `dashboard`, macOS only): drives the `warden` CLI (`dashboard/cli.rs`, found via `~/.warden/desktop.json`), never the lease store, so CLI and dashboard stay in sync. Spawns scrub owner env; background polls set `WARDEN_TELEMETRY_DISABLED=1`.
- Session secrets (the `warden` kind's `iceServers` excepted, and the `provider` kind's only where the webview itself is the WebRTC peer: WebView2 on Windows) never cross `invoke` toward JS and never go to argv, env, logs or the DOM.
- No entitlements file and no App Sandbox, on purpose: the viewer only receives WebRTC video (the `provider` kind's native path receives UDP in Rust on macOS), needs no camera or microphone. `macOSPrivateApi` (transparency) rules out the Mac App Store.
- A viewer secret or capability change needs a reason; add a window capability only with the control that needs it.
- Kept from the `viewer` days (renaming breaks installs): binary `warden-viewer`, asset `warden-viewer-<target>.tgz`, `WARDEN_VIEWER_*`, `$WARDEN_HOME/viewer`, bundle id `nz.co.delacour.warden.viewer`.
