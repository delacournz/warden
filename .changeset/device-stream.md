---
"@delacour/warden": minor
---

- New internal `warden __device-stream --lease <id>`: streams a leased simulator or emulator live over WebRTC (H.264 at up to 60 fps) through the `warden-stream` publisher, with NDJSON signalling on stdin/stdout. Viewer input from the data channel lands on the device as live touch, and `goHome` / `openUrl` frames are handled too. A refusal is one `{"t":"error","code"}` line: `USAGE`, `LEASE`, `UNSUPPORTED` or `SOURCE`. `--check` names the publisher the host would run.
- Hosts allow `__device-stream` over `warden host`, so a laptop can stream a host lease.
- ICE policy for live streams:
  - `--ice auto` (the default) uses host candidates plus Cloudflare's public STUN. `lan` uses host candidates only and makes no external calls.
  - Precedence: `--ice`, then `WARDEN_STREAM_ICE`, then `stream: { ice }` in `warden.config.ts`.
  - `--ice turn` exits 2 `USAGE`: it needs warden cloud.
  - Bring your own TURN with `WARDEN_STREAM_ICE_SERVERS` (JSON iceServers) or `--ice-servers`. The servers reach the publisher through its environment, never its argv, and are never logged: a `warden host` refusal and the `host attach` log show `<redacted>` in place of an `--ice-servers` value.
- `warden-stream` now ships beside `warden-simd` in `@delacour/warden-darwin-arm64` and in the helper release tarball, so `warden doctor --fetch-helper` and `warden host setup` install it. `WARDEN_STREAM_PATH` overrides where it is found.
- `warden doctor` shows a `stream-publisher` row. `warden host doctor` shows a `stream` check, which only warns when the host has no publisher.
