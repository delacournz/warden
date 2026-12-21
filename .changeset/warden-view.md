---
"@delacour/warden": minor
---

- `warden view [leaseId|remoteId]` opens a hosted device in the warden viewer window, where you watch the screen and tap, swipe and type. With no argument it uses your only remote lease. `--watch` makes the window read-only, `--detach` leaves it open on one 30 minute token and returns, and `--json` prints `{ leaseId, remoteId, scope, detached, exitCode }` (plus `pid` when detached).
- While the window is open, `warden view` refreshes its token and keeps the hosted device and the lease alive. Closing the window or pressing Ctrl+C ends the command.
- `warden claim <platform> --remote --view` opens the viewer as soon as the device is ready and stays until it closes.
- The viewer is downloaded on first use for macOS and Windows and checked against the release's `SHA256SUMS`. `WARDEN_VIEWER_URL` points the download at a mirror, and `WARDEN_VIEWER_PATH` runs a local build.
- `warden view <lease>` for a device on this Mac or a host's still streams live, and a hosted device (a remote lease or its id) opens the hosted session; `--detach` is for hosted devices, `--browser`, `--ice` and `--ice-servers` for the others.
- `warden view --ice turn` (or `WARDEN_STREAM_ICE=turn`) relays the live stream through warden cloud's TURN servers only, for networks that block peer-to-peer traffic. It needs `warden login`, and says so when you are logged out or when warden cloud has no TURN servers for you. While logged in, `--ice auto` adds them as a fallback when there is no direct path, and streams with STUN alone when warden cloud can't hand them out. `warden __device-stream --ice turn` now runs when TURN servers come with it (stdin, `--ice-servers` or `WARDEN_STREAM_ICE_SERVERS`). The credentials reach the viewer and the stream over stdin only.
- A host added with `warden host add --cloud` streams too: the signalling goes through warden-api, the picture never does.
