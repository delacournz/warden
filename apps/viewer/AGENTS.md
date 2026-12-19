# Warden viewer

> `@delacour/warden-viewer`: Tauri v2 desktop app that shows and drives iOS/Android devices, one window per device in one app (one dock icon). `warden view` (apps/cli `src/viewer/view-live.ts`) spawns it for a `warden` session. Private and non-shipping from npm; the CLI downloads the built binary (`apps/cli/src/viewer/`). Targets: macOS (arm64, x64) and Windows. Linux is not supported (WebKitGTK WebRTC is off): the app prints an error event and exits 1.

## Stack

Tauri v2, Vite, React 19, TanStack Router (file routes, `__root` + `index`), Tailwind v4, `@delacournz/apogee` (optionalDependency, needs `NPM_TOKEN`; without it typecheck and build fail here only), Phosphor icons, Rust (`tokio` local sockets, `tauri-plugin-dialog`, `tauri-plugin-log`). Tests: `bun test` (TS), `cargo test` (Rust).

## Process contract (the CLI implements the other side; keep it exact)

Each CLI spawn is one device's session. The spawned process is a headless **relay** (see Processes); everything below is what the CLI sees from it.

- Launch: the binary with no args. Nothing secret on argv or env.
- stdin, JSON lines:
  - First line names its session `kind`: `"warden"` (a self-hosted device streamed by warden, below) or `"provider"` (the default when `kind` is missing). This build carries `warden`; `provider` is parsed and refused (`{"event":"error","message":"provider sessions are not supported in this build"}`, exit 1). Any other value, or a line that is not a JSON object, is a bad first line (`invalid session JSON: …`, exit 1).
  - Later lines go to the session's kind (`Session::apply_line`).
  - EOF with `detached:false`: the parent died; close the window, exit 0.
  - EOF with `detached:true`: keep the window; the kind decides when the session ends.
- stdout, JSON lines only: `{"event":"ready"}` (window up), `{"event":"streaming"}` (first frame, once), `{"event":"close","release":boolean}` (attached only, the user's close choice just before exit 0), `{"event":"error","message"}` (fatal), `{"event":"signal","data":{…}}` (a kind's line for the CLI to pass on; `warden`: the webview's `answer` / `candidate` / `end-of-candidates` for `warden-stream`), `{"event":"closed","reason":"window"|"eof"|"detached"|"superseded"|"shutdown"}` (the relay, just before exit 0: why the session ended; only `window` is the user closing it, and `warden view` releases a host lease on nothing else; a host that drops after `ready` prints none). Logs go to stderr.
- Exit: 0 on window close or stdin EOF, 1 on a fatal startup error (bad first line, refused kind, unsupported OS, no host reachable within 5 s).
- Same device opened again while its window is up: the window is reused (retitled, reloaded, focused) with the new session; the previous relay exits 0.

## Processes (relay and host)

```
CLI ──spawn──▶ warden-viewer (relay: no args, no Tauri, no dock icon)
                 │ stdin/stdout JSON lines (the contract above)
                 ▼ owner-only local socket, JSON frames
               warden-viewer --host (one per install, detached, the only Tauri app)
                 ├─ window dev-<deviceId>: session
                 └─ window dev-<deviceId>: …
```

- `--host` is internal: only a relay passes it. Never document it for users or call it from the CLI.
- Relay (`src-tauri/src/relay.rs`): validates the first line (`session::parse_start`), connects to the host or starts it (`setsid` on macOS; `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW` on Windows; stdin/stdout null, stderr appended to the endpoint's `.log`), sends `open` / `refresh` / `eof`, prints the host's `ready` / `streaming` / `close` / `error`, and `closed` with its reason. Exits 0 on `closed` or a dropped socket after `ready`, 1 on `error` or a drop before `ready`; `closed: shutdown` before `ready` (host exiting) reconnects, up to 3 times.
- Host (`src-tauri/src/host.rs` logic, `lib.rs` Tauri side): no initial window (`tauri.conf.json` `windows: []`); one `dev-<deviceId>` window per `open` (420×900, same chrome). EOF from an attached relay or the relay dropping closes that window only; EOF from a detached one answers `closed: detached` and keeps the window. Closing a window sends its relay `closed: window`. The host exits 2 s after the last window and relay are gone (10 s after start with no relay); `ExitRequested` without a code is prevented so closing the last window doesn't end it early.
- Frames (`src-tauri/src/ipc.rs`, `proto: 1`): relay→host `{"t":"open","proto":1,"line":"<first stdin line>"}`, `{"t":"refresh","line":"…"}`, `{"t":"eof"}`; host→relay `{"t":"ready"}`, `{"t":"streaming"}`, `{"t":"close","release":boolean}`, `{"t":"closed","reason":"window"|"eof"|"detached"|"superseded"|"shutdown"}`, `{"t":"error","message"}`, `{"t":"signal","data":{…}}` (the `signal` event; `proto` stays 1, relay and host are always the same build). 64 KiB max per line; decode errors never quote the line (it may hold a secret).
- Endpoint: key `<CARGO_PKG_VERSION>-<fnv1a(exe path) 8 hex>`, so each install and each dev build gets its own host. macOS: `$TMPDIR/warden-viewer/<key>.sock` (dir 0700 and owned by us, or refused; socket 0600; `/tmp/warden-viewer-<uid>/` when the path would pass 100 bytes), peers with another uid are dropped. Windows: `\\.\pipe\warden-viewer-<key>-<user>` with `first_pipe_instance` and `reject_remote_clients`, default pipe ACL.
- Election: a relay that can't connect takes `flock` on `<key>.lock`, re-probes, unlinks a stale socket, spawns the host, then retries the connect with backoff. The host binds under the same lock and exits 0 when another host already answers.
- Session lines travel only inside `open.line` / `refresh.line` over the owner-only socket: never argv, env or logs.

## Architecture

Rust owns the session. The webview makes no network requests of its own to a server (CSP has no remote `connect-src`; a `warden` session's WebRTC peer reaches only the ICE servers and the device's publisher) and never sees a session's secrets, bar the `warden` kind's `iceServers`.

### Core vs session kinds

The core (window registry, relay/host IPC, aspect lock, `viewer_info` / `viewer_streaming` / `fit_window`, the window layout and interaction layer) never depends on a session kind. Each kind lives in its own directory and is wired in at a few marked lines, so a build adds or drops one there:

| | Rust (`src-tauri/src/`) | TS (`src/`) |
|---|---|---|
| core | `lib.rs`, `session.rs`, `registry.rs`, `host.rs`, `relay.rs`, `ipc.rs`, `commands.rs`, `aspect*.rs` | `_routes/`, `core/api/device.api.ts`, `modules/interaction/`, `modules/toolbar/`, `modules/stream/*` |
| wiring | `lib.rs`: the kind's `mod`, its `install(builder)` and its `route(invoke, &core)` (core alone: `.invoke_handler(core)`); `session.rs`: the kind's arm in `parse_start` | `_routes/index.tsx`: the kind's line in `windowFor` |

This build wires the `warden` kind. A kind's section below says what it adds.

- `src-tauri/src/session.rs`: `Kind`, `parse_start` (reads `kind`, hands the line to that kind's parser, refuses a kind this build does not carry with `StartError::Unsupported`), the `Session` trait every kind implements (device id, title, scope, platform, detached, `info_extra`, `apply_line` for later stdin lines, `superseded` after a takeover, `started` when its window is up, `into_any` for the kind's own commands), `ViewerInfo` (core fields + `kind`, the kind's extras flattened), contract events. `testing::FakeSession` (`"kind":"test"`, tests only) keeps the core's tests kind-free.
- `src-tauri/src/registry.rs`: `Registry` of `Viewer`s keyed by window label (`dev-<deviceId>`): the current `Arc<dyn Session>` (a takeover swaps it), `streaming` latch, `EventSink` (the relay), and a generation that takeover and close bump so stale watchers stop.
- `src-tauri/src/commands.rs`: `ApiError` (`{code, message}`), `viewer_for` (`NO_SESSION`), the core commands (`viewer_info`, `viewer_streaming`, `fit_window`, each resolving its session by the calling window's label), `save_png` (save panel, write off the runtime workers; for a kind's screenshot) and `command_set!`: one `module::command` list gives a set's invoke handler and its names, so a kind's `route` sends its names to its handler and the rest to the core's. Errors serialise as `{code, message}`.
- Capabilities (`capabilities/default.json`, windows `dev-*`): `core:default`, `dialog:default`, `log:default` and the window ones below.
- `src/core/api/device.api.ts`: core `invoke` wrappers (`call`, `DeviceError` carries `code`), `ViewerInfo` (core fields + `kind`), the `InputFrame` vocabulary.
- Window per kind: `_routes/index.tsx` loads `viewer_info` and picks the kind's window (`windowFor`). `stream/viewer.tsx` (core) takes the kind's session hook (`UseSessionUi`, `stream/session-ui.ts`), called once per render: it returns the stream (`useDeviceStream(enabled, start)` with the kind's receiver, `use-video-session.ts` into one `<video>`), the request transport (`DeviceApi`) and frame transport (`LiveInput`), `deviceScreen`, the low-balance badge (`false` / no-op for a kind without one), `requestClose` and the kind's overlays. Stream types live in `stream/stream-session.ts`; `stream-state.tsx` draws connecting / failed / expired / stopped.
- `src/modules/interaction/`: the input path, active only in drive mode (never in `view` scope or watch mode). `interaction-layer.tsx` wraps the picture and maps pointers to **device points** (`geometry.ts`, using `deviceSize` from `deviceScreen()`, fetched once streaming; never picture pixels). `touch-session.ts` classifies a press (12 px drag, 500 ms long press, else tap; 8 ms move throttle) and calls `DeviceActions`. `createDeviceActions({device, onError})` (`device-actions.ts`, `viewer.tsx` memoises it) implements them over the kind's `DeviceApi`: touch events buffer and nothing is sent until `touchUp`, which becomes `tap`, `longPress` (press point + duration), a `swipe` or a `drag`; `flick.ts` picks swipe when the release took under 250 ms and travelled 40 points or more (dominant axis), else drag along the real path. Two-finger events buffer until `multiTouchUp` (pinch at their centre). With the kind's live transport ready, touches stream as down/move/up frames and goHome, shake, location, input, key, openUrl, orientation, multiTouch are frames too (`transport.ts`: a press keeps the path it started on); otherwise the request path above runs, and a live send failing with `NO_INPUT` falls back to it. `setOrientation` is a no-op over the request path, so Rotate is enabled only while live input is ready. Orientation lives in `viewer.tsx`: a source may keep the frame portrait on rotate (UI turned clockwise inside it), so landscape lays the picture out swapped and turns it -90° (`stream/picture-style.ts`, `cqw`/`cqh` against the screen box), fits the window to the inverted aspect (`effectiveAspect`), and `geometry.ts` un-rotates pointers into portrait points (`LANDSCAPE_TOUCH_SPACE`: `native` sends the portrait point, `rotated` the displayed landscape point; flip it if a hands-on check says so). A rejected call goes to `onError` (shown as the notice). `text-batcher.ts` debounces typing into `input`. `logActions` only logs (previews, tests).
- `src/modules/toolbar/`: apogee bars. `Titlebar` (top: title, status badge, low-balance badge, keep on top, minimize, close) and `ActionBar` (under the screen: open URL, screenshot, `DeviceControls`, watch/drive toggle; only screenshot in `view` scope; tooltips and the open-URL popover open upwards via `HintSideContext`) and `DeviceControls` (home, shake, rotate, set location; rotate stays disabled, "Needs live input (coming soon)", unless `canRotate`, which is the live transport's ready state).

### `warden` kind

A self-hosted device streamed by `warden-stream` (`warden __device-stream`, run by `warden view` here or on a host over ssh). The webview is the WebRTC peer; Rust only relays signalling.

- First line: `{"kind":"warden","deviceId","title","platform":"ios"|"android","scope":"drive"|"view","detached":false,"iceServers":[RTCIceServer…]}` (`deny_unknown_fields`; `detached:true` refused: the CLI owns the stream; `iceServers` an array of objects, default `[]`).
- Later stdin lines: the publisher's NDJSON (`offer`, `candidate`, `end-of-candidates`, `state`, `stats`, `keyframe-request`, `error`) plus `__device-stream`'s own `screen` (`{platform,width,height}`, device points), `input-error` (`{type,message}`) and `screenshot` (`{id,seq,last,data}` base64 pieces of ≤32 KiB, or `{id,error}`). `src-tauri/src/warden/mod.rs` forwards every line live and keeps the first 512 that are not `stats`, `input-error` or `screenshot` to replay to a new subscriber, so a reload re-answers the same offer.
- Commands (`warden/commands.rs`, `WARDEN_COMMANDS`): `warden_subscribe(on_signal: Channel)` → `{iceServers}` (log replay, then live), `warden_signal(data)` (only `answer` / `candidate` / `end-of-candidates` / `close`; out as the `signal` event), `warden_save_screenshot` (raw PNG body + `x-name` header → `save_png`).
- TS (`src/modules/stream/warden/`): `signal.ts` (`Inbound` / `Outbound` unions, `parseInbound`), `peer.ts` (answers the offer, queues candidates until the remote description, drops `.local` candidates, moves on `input-moves`, the rest on `input`), `device.ts` (`DeviceApi` from frames only; pinch refused), `hud.ts` (`<fps> · <rtt> · <Mb/s> · P2P lan|tailnet|srflx|TURN`, the window's decoded fps when known; shown as `statusDetail` in the titlebar status tooltip, never over the picture), `screenshot.ts` (`createScreenshotRequests`: a `{type:"screenshot",id}` frame, `__device-stream` answers with the native-resolution PNG as numbered base64 `screenshot` lines or one with `error`, 15 s timeout; `screenshotName` → `<device>-<YYYYMMDD-HHMMSS>.png`), `use-warden-session.tsx` (subscribes a tick after mount, so StrictMode's double mount answers once; `state` lines → status; `screen` → `deviceScreen`; `input-error` → the notice; `screenshot` → `createScreenshotRequests`; screenshot = the native one, else the `<video>` frame with the reason in the notice).
- `iceServers` is the one secret that reaches JS: the webview is the peer and needs BYO TURN credentials to use them. They come only from the first line, never go to argv, env, logs or the DOM, and the CLI hands them to `__device-stream` on its stdin.

## Window chrome

- Undecorated, transparent window (`decorations: false`, `transparent: true`, `shadow: true`); the rounded surface is CSS. `macOSPrivateApi` is on for transparency on macOS, which rules out the Mac App Store (the viewer never ships there).
- The titlebar and the action bar under the screen are ours: `data-tauri-drag-region` on each bar, non-interactive children `pointer-events-none`. Window controls are custom buttons plus Cmd/Ctrl+W (close) and Cmd/Ctrl+M (minimize).
- Window capabilities are exactly `core:window:allow-start-dragging`, `allow-minimize`, `allow-close`, `allow-set-always-on-top`. Add one only with the control that needs it.
- `TITLEBAR_HEIGHT`, `ACTIONBAR_HEIGHT` and `SCREEN_PADDING` (`src/modules/toolbar/layout.ts`) feed both the screen padding markup (`screenPadding()`) and `fit_window` (`CHROME_HEIGHT`/`CHROME_WIDTH`), so the window fits the stream aspect. The screen box itself is sized to the device's displayed aspect inside the screen area (`stream/picture-style.ts` `screenBoxStyle`, container query units), so a size the lock never saw (a programmatic resize, maximise, a Snap layout) leaves the window's background around the screen, never black bars. The titlebar shows the title without its trailing ` · warden` (`toolbar/title.ts`).
- Aspect lock: `fit_window` runs on the first frame and again when the stream aspect changes >1% (rotation, `window-fit.ts`). It keeps the video area's long edge, so a rotation swaps the screen around the window's centre (`aspect::fit`, 90% of the monitor at most), and swaps the minimum size for landscape. It also stores a per-window lock (`src-tauri/src/aspect.rs`: `constrain` keeps the dragged axis, derives the other, holds the 260×420 minimum) that native resize hooks apply mid-drag, so the video never letterboxes: macOS adds `windowWillResize:toSize:` plus `windowWillStartLiveResize:` / `windowDidEndLiveResize:` to tao's `TaoWindowDelegate` at runtime and re-sets each window's delegate (`aspect_macos.rs`); Windows subclasses the HWND and rewrites the `WM_SIZING` rect (`aspect_windows.rs`). Edge drags keep the dragged axis; corner drags take the nearest size with the ratio (least squares, continuous). macOS proposes start size + pointer travel, so a drag is classified against its start size (`aspect::Session`), never the last frame, or a diagonal drag flips between axes and jitters. Locks are keyed by native handle and dropped on `Destroyed`.
- App icon (`src-tauri/icons/`) is generated from warden-monorepo's `packages/brand/assets/warden/icon-1024.png`, never hand-edited: `bun run icons` (fetches it from GitHub `@develop` via `gh`; `--ref <ref>`, a local `<brand-dir|png>` arg or `WARDEN_BRAND_DIR` instead). It copies back only what `bundle.icon` lists plus `icon.png`; `source.sha256` pins the master, so an unchanged one is a no-op (`--force` to regenerate; `.icns` output is not byte-reproducible).

## Commands

```bash
bun run dev            # tauri dev (Vite :3231 + Rust); feed the stdin JSON by hand
bun run build:frontend # tsc + vite build
bun run tauri:build -- --debug --bundles app   # macOS bundle
bun test               # TS unit tests
bun run test:rust      # cargo test (the viewer, then crates/warden-rtc)
bun run typecheck && bun run check
```

Smoke: `echo '{"kind":"provider","deviceId":"d1","title":"t","platform":"ios","scope":"drive","detached":false}' | "<bundle>/Contents/MacOS/warden-viewer"` prints `{"event":"error","message":"provider sessions are not supported in this build"}` and exits 1; a live `warden` session is `WARDEN_VIEWER_PATH=<bundle>/Contents/MacOS/warden-viewer warden view <leaseId>`. Host logs: `$TMPDIR/warden-viewer/<key>.log`. `bun run cli:link:viewer` (repo root) builds the debug bundle and points the linked `warden` at it (`WARDEN_VIEWER_PATH`).

## Release

`release.yml`'s `viewer` job (matrix: `darwin-arm64`, `darwin-x64` cross-compiled on the Mac runner, `win32-x64` on `windows-latest`) runs `tauri build`, `bun run pack:asset <target>` (writes `dist-assets/warden-viewer-<target>.tgz` with `warden viewer.app/` or `warden-viewer.exe` at the archive root, via `tar` so the exec bit and symlinks survive) and uploads it. `publish` merges the three sha256 lines into the release's `SHA256SUMS` and attaches the tarballs. The CLI downloads them for tag `v<version>` (or `WARDEN_VIEWER_URL`: `https:`, loopback `http:`, `file:`), checks `SHA256SUMS`, reads the tarball through before `tar` runs (files, directories, symlinks that stay inside; nothing else) and walks the unpacked tree before moving it into place, keeping packed modes less setuid / setgid / sticky and group / other write: keep packing with `tar` and never add a hard link, device or absolute / escaping symlink.

Secrets (repo, or the `release` environment the job runs in). All signing ones are optional: missing, the build is unsigned and a `::warning::` is printed.

| Secret | What |
|---|---|
| `NPM_READ_TOKEN` | classic PAT with `read:packages`, installs `@delacournz/apogee` (required) |
| `APPLE_CERTIFICATE` | base64 of the Developer ID Application `.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | the `.p12` password |
| `APPLE_SIGNING_IDENTITY` | e.g. `Developer ID Application: Name (TEAMID)` |
| `APPLE_API_ISSUER` | App Store Connect API issuer id |
| `APPLE_API_KEY` | App Store Connect API key id |
| `APPLE_API_KEY_CONTENT` | the `.p8` key file's content (written to a temp file, passed to Tauri as `APPLE_API_KEY_PATH`) |
| `WINDOWS_CERTIFICATE` | optional, base64 of an Authenticode `.pfx` |
| `WINDOWS_CERTIFICATE_PASSWORD` | optional, the `.pfx` password |

All six `APPLE_*` must be set for macOS signing; otherwise none is used. Signed builds use the hardened runtime and are notarized and stapled by Tauri. There is no entitlements file on purpose: the viewer only receives WebRTC video (in the webview: WKWebView on macOS, WebView2 on Windows), needs no camera or microphone, and is not sandboxed. Do not enable the App Sandbox. Windows builds a bare exe (`--no-bundle`); the `windows_subsystem = "windows"` GUI process still reads the parent's piped stdin/stdout.

Local pack: `bun run tauri:build -- --bundles app && bun run pack:asset darwin-arm64` (add `--profile debug` after a debug build).

## Rules

- TDD: pure logic gets a failing `*.test.ts` first; Rust pure bits get `#[cfg(test)]` tests.
- A session's secrets never cross `invoke` toward JS (one exception: the `warden` kind's `iceServers`, above), and never go to argv, env, logs or the DOM.
- No `any`, no barrel exports, no comments inside JSX, no new plugins or capabilities without a reason.
- `routeTree.gen.ts` is generated by the Vite plugin and committed.
