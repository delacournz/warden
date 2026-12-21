# Warden viewer

Tauri v2 desktop app, one window per device (`warden view`). Code and `src-tauri/src/*.rs` module docs are the reference.

- Two session kinds: `warden` (self-hosted) and `provider` (a hosted device from `claim --remote`, spawned by `apps/cli/src/remote/viewer.ts`). The `provider` contract (token, refresh, billing, close-stops-device) is in `src-tauri/src/provider/AGENTS.md`.
- The CLI implements the other side of the relay stdin/stdout contract (`session.rs`, `ipc.rs`): change both together.
- `--host` is internal to the relay: never document it for users or call it from the CLI.
- Session secrets (the `warden` kind's `iceServers` excepted) never cross `invoke` toward JS and never go to argv, env, logs or the DOM.
- No entitlements file and no App Sandbox, on purpose: the viewer only receives WebRTC video (the `provider` kind's native path receives UDP in Rust on macOS), needs no camera or microphone. `macOSPrivateApi` (transparency) rules out the Mac App Store.
- A viewer secret or capability change needs a reason; add a window capability only with the control that needs it.
