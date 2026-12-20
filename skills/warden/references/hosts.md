# Hosts: drive another Mac's devices (`warden host`)

A **host** is another Mac (a desk Mac, a Mac mini over Tailscale, EC2 Mac, MacStadium, a teammate's Mac) running its own warden: its own lease store, sims, golden images and helper. The laptop's warden drives it over `ssh`. No warden account is needed.

## Set one up (a person, once per host)

| Step | Command | What happens |
|---|---|---|
| 1 | `warden host add <name> --ssh user@host[:port] [--identity <key>] [--proxy-command <cmd>] [--jump <bastion>] [--host-key 'ssh-ed25519 AAAA…'] [--json]` | First contact: pins the host key in `$WARDEN_HOME/hosts/<name>.known_hosts` (the first key seen, or `--host-key`), reads the host's warden version if it has one. Not reachable = nothing recorded |
| 2 | `warden host setup <name> [--setup-identity <key>] [--binary <file>] [--install-dir <dir>] [--authorized-keys <file>] [--golden] [--no-helper] [--json]` | With the setup key (a normal shell): installs this warden version at `~/.local/bin/warden` (no sudo; the release binary, downloaded on the laptop with `gh`, or over HTTPS from the public release when `gh` is missing or logged out, checked against `checksums.txt`; or `--binary` for a dev/local build), `doctor --fetch-helper` (`--no-helper` skips), `golden ensure` with `--golden`, then `warden host grant --replace` of the laptop's own key (`$WARDEN_HOME/hosts/id_ed25519`, made once, comment `warden:<machineId>:<user>`). The host record switches to that key and keeps the setup key, so `warden host setup <name>` again (an upgrade) logs in with it; a record from before that falls back to ssh's default keys |
| 3 | `warden host doctor <name> [--json]` | Reachable, key accepted, same version (any of these failing = exit 1 or its `HOST_*` code), then the host's `doctor --leases`: drift there (stale rows, orphan claim keys) is a `warn` line with the finding kinds (`checks[].warning: true`, still exit 0); fix it on the host with `warden doctor --leases --fix` |

`warden host ls [--json]` · `warden host rm <name>` (also drops the pinned key).

## A machine with no inbound ssh: CI runner, fresh hosted Mac (`host attach`)

| Where | Command | What happens |
|---|---|---|
| laptop | `warden host key [--json]` | Prints this laptop's warden key (made on first use) → `{ publicKey, identity }` |
| the machine | `warden host attach --grant <key line \| .pub> [--as <name>] [--listen <addr>] [--port <p>] [--tailscale \| --advertise <addr> \| --jump <user@bastion> --jump-port <p> [--jump-identity <key>]] [--for <duration>] [--json]` | No sudo: a user-level sshd (`/usr/sbin/sshd`, keys only, no root/agent/X11; `$WARDEN_HOME/attach/`) whose only key is the laptop's, through the forced `__host-serve`. `--tailscale` listens on `tailscale ip -4`; `--advertise` names the address the laptop dials (a userspace tailscaled forwards to loopback); `--jump` dials out `ssh -N -R <jump-port>:127.0.0.1:<port>`. Prints the laptop's `warden host add …` line (JSON: `{ name, port, hostKey, add }`), then a live log on stderr while it holds: the laptop's first connection, each command it runs (`heartbeat` is quiet), refused commands, and any other or refused key. Holds until Ctrl-C / SIGTERM / `--for`, then stops sshd |
| laptop | the printed `warden host add <name> --ssh <user>@<addr>:<port> [--jump …] --host-key '…' --granted` | `--granted`: the host already grants this laptop's key, so it is used at once and no `host setup` is needed. Then `warden host doctor <name>` |

Example GitHub Actions workflow (macOS runner, userspace tailscaled, `TS_AUTHKEY` secret): `.github/workflows/remote-host.yml` in the warden repo.

## No inbound at all: through warden-api (`host uplink`, `host add --cloud`)

| Where | Command | What happens |
|---|---|---|
| the runner Mac (enrolled) | `warden host uplink [--token-file <file>]` | One outbound WebSocket to the relay the enrolment named (`<relayUrl>/v1/hosts/uplink`), Bearer = the host credential (`--token-file`, default the one `host enroll` saved; never a flag value or env). Not enrolled, or the credential file missing, unreadable or empty = one `not starting: …` line naming the fix and exit 0 (so the LaunchAgent does not restart it every 10 s). Sends `hello` (protocol 2), a `stat` every 15 s ± 20 % (capacity and queue counts, measured RAM/CPU %: no names, paths, ids), stores each `policy` the relay sends. Each command a laptop sends runs through the same forced `__host-serve`, allowlist and TTL leases as ssh, in its own process group (killed whole when the channel ends). Refused on that channel only (stderr reason, exit 2): an `owner.org` missing or not the enrolled org, `cmd` over 64 words or 16 KiB, a 33rd open channel on the runner, a 9th for one user; a spawn failure = exit 255. Redials 1 s → 30 s, jittered; holds until Ctrl-C / SIGTERM. Ends for good, exit 0 with the reason (so the LaunchAgent does not restart it): 4401 credential refused (enrol again), 4403 credential revoked (`warden host unenroll`, then enrol again; the credential is not deleted for you), 4409 another uplink for this runner took over, 4410 hosted session ended, or a relay older than protocol 2 |
| laptop | `warden host add <name> --cloud [--host-id <id>] [--json]` | Uses this laptop's `warden login` session (account + org pinned on the record): picks `--host-id`, else the account's host called `<name>`, else its only one. Records it with the hosted session's end (`expiresAt`) and reads its warden if it is online. Can't go with `--ssh`, `--identity`, `--proxy-command`, `--jump`, `--host-key`, `--granted` |

### Org runner: enrol a Mac with a one-time code (`host enroll`, no ssh keys)

An org owner or admin makes a code in the web app (Runners → Add runner: `wre_…`, single-use, 15 min). On the runner Mac, as the user who stays logged in:

| Command | What happens |
|---|---|
| `warden host enroll [--token-file <file>] [--api <url>] [--no-service] [--json]` | Reads the code from a hidden prompt (stdin is a terminal, even with stderr redirected), `--token-file`, or piped stdin; **never an argument** (refused: argv shows in `ps` and shell history). `--api`, else `$WARDEN_API_URL`, else the hosted one; `https://` only (`http://` for localhost). `POST /v1/hosts/enroll` with the code, warden version, os, arch and RAM/core totals (no name: the admin names the runner when making the code, and renames it in the web app) → host credential (`whc_…`) written to `$WARDEN_HOME/hosts/uplink.token` (0600, atomic) and a pin `{hostId, organizationId, apiUrl, relayUrl}` in the store. `relayUrl` must be `wss://` host[:port] (`ws://` only to localhost), no path, query or user info. Then installs and starts the LaunchAgent (macOS only; elsewhere pass `--no-service`). JSON: `{ hostId, organizationId, apiUrl, relayUrl, tokenFile, service }`. The code and the credential are never printed. Refused or used code (HTTP 4xx) = ask for a new one; HTTP 501 = that warden-api has no enrolment yet. Already enrolled = `warden host unenroll` first |
| `warden host service status\|start\|stop [--json]` | The LaunchAgent `nz.co.warden.host-uplink` in `~/Library/LaunchAgents` (GUI session, not a daemon: Simulator needs the login session): runs `warden host uplink --token-file <path>`, `KeepAlive` on a crash only (`SuccessfulExit: false`: a final relay close exits 0 and stays stopped until `service start` or the next login), logs in `$WARDEN_HOME/logs/host-uplink{,.err}.log`. `start` rewrites the plist and `launchctl bootstrap`s it (already loaded = `kickstart -k`); `stop` = `bootout` (back at next login); `status` exits 1 unless running. JSON: `{ plist, state: { kind: not-installed \| not-loaded \| running (pid) \| stopped (lastExit?) } }` |
| `warden host doctor [--json]` (no name) | This runner: enrolment (host, org, relay) + credential file mode, service running with when the uplink last sent a stat (either failing = exit 1), then warnings (still exit 0): the Mac sleeps (`pmset -g`), auto-login off (a restart leaves it offline), Remote Login on (not needed once enrolled) |
| `warden host unenroll [--json]` | Stops and removes the LaunchAgent, deletes the credential file and the pin, **on this Mac only**: the runner stays listed in the web app until an org owner or admin removes it there (the text says so; JSON: `{ unenrolled: true, hostId, stillListed: true, note }`). Not enrolled = `{ unenrolled: false }`, exit 0 |

Then `claim --host`, `ui`, `app ensure`, `host run`, `host fetch` and `host doctor` work as over ssh. Not yet over the relay: `warden dev --host` (no port forward for Metro; row 151). A hosted Mac's leases are capped at its `expiresAt` and end `LEASE_LOST` `host_expired`. A relay failure is exit 255 like ssh's: `HOST_AUTH` for a refused session, else `HOST_UNREACHABLE` (`relay: HOST_OFFLINE` = no uplink).

## Claim on a host (`claim --host`)

`warden claim ios|android --host <name> [--profile <slug>] [--runtime <r>] [--count <n>] [--max <n>] [--wait <d> | --no-wait] [--priority <n>] [--label <x>] [--ttl <d>] [--idempotency-key <k>] [--json]`

→ `{ leases: [{ leaseId, host, remoteLeaseId, platform, udid, name, action, ttlMs, expiresAt?, label? }], udids }`

| Step | What happens |
|---|---|
| claim | The host's warden runs `claim <platform> --json --idempotency-key <key> --ttl <WARDEN_REMOTE_TTL, default 90s>` with the flags above: allocation, the boot queue and capacity are the host's. Its wait lines are printed here as `<host>: …` |
| unreachable | Tried 3 times with the same key, so a claim that landed before the link dropped comes back, not twice. Then exit 12 `HOST_UNREACHABLE`. `HOST_AUTH` is not retried |
| host refused | Its claim error keeps its code and exit (`NO_DEVICE` 5, `NO_CAPACITY` 7, …), prefixed `<host>: ` |
| lease | One local `host-device` lease per device, owned by the caller, `--ttl` as usual (default 30m). A hosted Mac's session end caps it (`expiresAt`) |
| keepalive | A detached `warden __host-keepalive --host <name>` (one per host) renews the host leases every 30 s while the local ones live |

`warden heartbeat` / `warden release [--shutdown]` on a host lease forward to the host (`heartbeat <remote ids> --json`, `release <remote ids> --json [--shutdown]`). An unreachable host on release is a note: the lease is gone here, and the host's expires within its TTL. With `--shutdown`, what the host shut down is listed (`shut down on the host <udid>`, joined into `--json` `shutdown`) and its reasons for leaving a device running become notes (`on the host: kept …`). `warden ls` shows a `HOST` column when there are host leases; `warden ls --hosts` lists only them. `warden check --udid <udid>` knows host leases. `warden host rm <name>` refuses while it backs leases.

`--host` can't go with `--remote`, `--view`, `--physical`, `--serial` or `--udid` (exit 1).

How a host lease ends without a release (`host_lost` in `warden events`; a `warden run` / `warden dev` holding it stops with `LEASE_LOST`, exit 11):

| `reason` | When |
|---|---|
| `unreachable` | 3 renewals in a row could not reach the host (≈ 90 s) |
| `remote_gone` | the host no longer holds the lease (its gc expired it, or a person released it there) |
| `host_expired` | a hosted Mac's session ended (`expiresAt`); heartbeats warn from 10 min before. Renewing is a person's call, never automatic |

A laptop that vanishes (sleep, crash, network) holds the host's device for at most its TTL: the host's lease has no pid, only heartbeat + TTL, and the host's gc reaps it.

## Drive a host's device (`warden ui`)

After `claim --host`, `warden ui` picks the host lease like any other (the only one held, `--lease <id>`, or `--udid <udid>`). The driver runs on the host (`<host's warden> __driver-serve --lease <remote id>` over its own ssh connection) and every call crosses ssh.

| Works on a host device | Not yet (exit 1 `usage`: `warden ui <verb> does not drive a host's device`) |
|---|---|
| `status`, `open <bundleId\|url>`, `snapshot`, `find`, `get`, `is`, `wait`, `press`, `tap`, `fill`, `type`, `key`, `scroll`, `gesture …`, `close [--release]` | `screen …` (screenshot, rotate, video, appearance), `home`, `back`, `alert`, conditions (`net`, `location`, `clock`, …), devtools (`eval`, `logs`, `tree`, …), `record …`, `bench` |

Put the app on it first: `warden app ensure --lease <host lease id> [--kind <dev|simulator|release>] [--json]` (or `--udid <udid>`) resolves the build here (cache, EAS or a local build, as for a local device), sends it to the host once per content hash (`$WARDEN_HOME/uploads/<sha256>/<name>` there; unused for 7 days = pruned), and installs that copy through the host's driver → `{ appPath, hash, source, installed: true, host, hostPath }`. Android builds for the host's CPU, not this machine's: the `arch` of the host's `warden version --json` sets `WARDEN_ANDROID_ABI` (`arm64` → `arm64-v8a`, `x64` → `x86_64`; cached apart from this machine's own builds). The host refuses an APK with no native code for its emulator (`abi_mismatch`, troubleshooting 159). Off macOS (a Linux/WSL laptop) an iOS build is never made here: the cache or EAS, else `local iOS build needs macOS` (exit 1, row 158), and `--kind simulator` falls back to the release kind. `--install-mode` / `--reset-keychain` are refused there. `open --metro`, `--kind` and `--project` are refused on a host device: `app ensure` it, then open it by bundle id.

`warden e2e` / `warden batch` on a host's devices: not yet. `close --release` releases the lease on the host too. Someone else's host lease is `device_foreign` (exit 2).

A person watches or drives it: `warden view [<lease id>] [--watch] [--browser] [--keep] [--release] [--no-shutdown] [--ice auto|lan|turn] [--ice-servers <json>] [--json]`, for a device lease here or a host lease. It opens the desktop viewer (downloaded once per version to `$WARDEN_HOME/viewer/<version>/`; under WSL on x64 the Windows viewer, `warden-viewer.exe`, put in `%LOCALAPPDATA%\warden\viewer\<version>\` and run through interop; `WARDEN_VIEWER_PATH` overrides; `WARDEN_VIEWER_URL` = download dir instead of the release, `https:`, `http://localhost` / `127.0.0.1` or `file:` only) playing `warden __device-stream` live over WebRTC (≈58 fps; for a host lease the stream runs on the host and its signalling rides ssh, or warden-api for a relayed host (`host add --cloud`); the media never goes through warden-api). The window is the peer: click = tap, drag = swipe, keys type, plus open URL / screenshot / home / shake / rotate / location / watch-drive in the bar under the screen (title, status and window controls stay on top); hover or focus the status in its titlebar for `<fps> · <rtt> · <Mb/s> · P2P lan|tailnet|srflx|TURN` (kept off the picture). Its screenshot button saves the device's native-resolution PNG (taken where the device is, sent over the stream; the stream's frame if that fails) as `<device>-<YYYYMMDD-HHMMSS>.png`; the picture keeps the device's aspect at any window size. Input the device refuses shows as a notice (`input: clearing a field first is not supported here`, keys other than Enter / Backspace). `--ice` (> `WARDEN_STREAM_ICE` > `stream.ice` > `auto`) as for the stream below, plus warden cloud TURN: `turn` = relayed pairs only (status `TURN`) through short-lived TURN servers from warden cloud (`POST /v1/rtc/ice`, 10 min; a stream keeps its relay past that, a later reconnect needs a new `warden view`), with your own TURN servers added if set; it exits 1 naming `warden login` when logged out or when warden cloud has none; `auto` while logged in adds warden cloud TURN as a fallback path, and quietly streams with STUN alone when warden cloud can't (2.5 s); `lan` never calls out. Either way the servers reach the viewer and the stream on stdin only; your own TURN: `WARDEN_STREAM_ICE_SERVERS` or `--ice-servers` (the flag wins; either reaches the stream on stdin, never its argv or logs; prefer the env, a flag shows in `ps`). No viewer for this OS, no connection within 5 s of the answer (15 s on a viewer's first launch after its download), or the stream ending mid-view warns `<reason> (tried: …); showing screenshots instead` and falls back to the page; `--browser` goes straight to it. The page is served on `127.0.0.1` (a random token path; only that host and origin) and opened in the browser (not with `--json`); frames come from the driver's screenshot (half scale, a few per second), a click is a tap, a drag a swipe, keys type (Enter / Backspace / Tab / arrows as keys, Esc = home), portrait input only. `--json`: one line, live `{ leaseId, host?, mode: "stream", watch, phases: { ready?, offer, answer, connected } }` (ms since start), page `{ leaseId, host?, mode: "browser", url, watch, reason? }`. `--watch` refuses input. Holds until the window closes, Ctrl-C (exit 0) or the lease ends (exit 11). Closing it (window or Ctrl-C, live or the page) releases the caller's own host lease like `warden release`: here, then on the host (`released <id> here and <remote id> on <host>`); an unreachable host (or a second Ctrl-C during that ssh call) leaves the host's copy to end within its remote TTL (`WARDEN_REMOTE_TTL`, 90 s) without the laptop's heartbeat. The host release is `release --shutdown`: the device is shut down only if warden created it or that lease booted it, otherwise it is left running with the host's reason (`released <id> here and <remote id> on <host>; shut down <device>` / `…; <device> left running (<reason>)`); a failed shutdown still counts as released. `--no-shutdown` releases but leaves the device booted (warm for the next claim). `--keep` keeps the lease and the device (`lease <id> is kept`). A local lease is kept on close (never shut down) unless `--release`: then closing the window (not a takeover, crash or lease end) releases the caller's own lease here like `warden release` (a running perf session on the device is stopped; `WARDEN_RECLAIM` applies) and otherwise leaves the device running (`released <id>; <device> left running`, or `released <id>; WARDEN_RECLAIM=<mode> applies to <device>`). **An agent that opens the view for a person and will keep using the device afterwards passes `--keep`**: the lease is the agent's, so the person closing the window would release it and the agent's next `warden ui …` fails. Only the person closing the window (or Ctrl-C) counts. A second `warden view` of the same device takes over the window: the first exits 0 with `another warden view opened <device>; this one closed and lease <id> is kept`. A viewer that crashes, reports an error, or loses its window process is not a close: exit 1, `the viewer exited with code <n>…; lease <id> is kept` or `the viewer's window went away without being closed; lease <id> is kept`. Another terminal's lease viewed by id is always kept; a lease on this Mac too, bar `--release`. A bare `warden view` picks only this terminal's own lease (a user lease belongs to the shell that claimed it; `bash -c "warden claim … && warden view"` is one shell, though bash runs the last command in its place): from another terminal pass the id; with none of its own it exits 1 listing the host leases here and `warden view <leaseId>`. `--detach` is for hosted devices only. Any device lease on this Mac can be viewed by id, live or as the page; the view heartbeats only the caller's own lease, so another terminal's lease ends on its owner's terms (exit 11).

The Warden desktop app also has a dashboard: `warden desktop [--install] [--json]` opens it (downloading the app like `warden view`), and on macOS so does opening `Warden.app` from Finder, Spotlight or the Dock with no device window up. It lists every device lease on this machine (`warden ls --json`, re-read on each `warden events --follow --json` event and every 10 s): a claim or release from any terminal or agent shows within a second, a host lease or one that ends without a logged release within 10 s. **New session** claims (`warden claim <platform>`) and opens it with `warden view <id> --release`: closing that window releases it. **View** opens any device lease (`warden view <id>`, with `--release` for the dashboard's own, so its window still releases it on close); **Release** runs `warden release <id>` and asks first when the lease is not the dashboard's own. macOS only for now (elsewhere exit 1 `warden desktop is macOS only for now (warden view still works under WSL)`). `--install` copies `Warden.app` into `~/Applications`; `warden view` then opens that copy while it is from the same warden version, and `warden desktop` refreshes it after an update. `~/.warden/desktop.json` (always under `$HOME/.warden`, whatever `WARDEN_HOME` is; `{ cli, wardenHome, version, installed? }`, written by `warden desktop`, and by `warden view` only when it is missing or names a CLI that is gone) is how the app finds the CLI; with none it tries `warden` on the login shell's PATH. `--json`: `{ schemaVersion, app, installed }` (`warden.desktop`).

## Dev client on a host's device (`warden dev --host`)

`warden dev [ios|android] --host <name> [--port <from:span>] [--no-open] [--json] [-- <expo start args>]`: claims a device on the host (like `claim --host`; `--profile`, `--runtime`, `--ttl`, `--label`, `--wait`, `--priority` pass on), leases a Metro port **here** and starts Metro here, sends + installs the dev build there (as `app ensure`, Android for the host's ABI, while Metro warms up), then opens one `ssh -R <host port>:127.0.0.1:<port>` so Metro answers on the host's loopback, and points the dev client at it (iOS `http://127.0.0.1:<host port>`, Android `http://10.0.2.2:<host port>`). The host leases its end of the forward (`port claim` there, from 8091) and holds it only while that ssh lives. Devtools and fast refresh ride the same port.

- Plain output only (no dashboard). `--json` prints one line `{ host, udid, leaseId, port, remotePort, metroUrl }` once the dev client is pointed.
- Ends on Ctrl-C (exit 0), Metro exiting (its code), the tunnel dropping (1) or the host lease lost (`LEASE_LOST`, 1); always stops Metro, closes the tunnel and releases both leases (here and on the host).
- Refused with `--host`: `--udid`, `--lease`, `--install-mode`, `--reset-keychain`, `--clean`, `--hud`, `--devtools`, `--physical`; a bare React Native app (Expo dev clients only).

## Run a warden command there (`host run`, `--host`)

`warden host run <name> -- <warden command…>` (short: `warden --host <name> <command…>`) runs one allowed command with the host's warden over ssh (a TTY when this terminal is one): its output, its exit code. ssh's own failure is `HOST_UNREACHABLE` / `HOST_AUTH`; a command the host refuses exits 2.

| Runs there | Notes |
|---|---|
| `perf <sub> …` (every subcommand) | device-bound ones act on your own lease only: a local host lease id after `--lease` becomes the host's; no `--lease` = your only device on that host (none or several → error). `--udid`, `--serial`, `--claim`, `--platform`, `--physical`, `--profile`, `--runtime`, `--force`, `--allow-mutate-foreign` refused. `report` / `query` / `diff` / `ls` / `tools` take no lease; each flag is on a per-subcommand allow-list (see below) |
| `golden ls`, `golden ensure` | `golden prune` refused |
| `builds ls` | `builds rm` / `prune` / `import` refused |
| `capacity`, `queue` | the host's budget and boot queue |

`warden e2e` / `warden batch` are not run this way (they would run code on the host).

Evidence back: `warden host fetch <name> perf <session id> [--out <dir>] [--json]` copies the session's directory (report, metrics, traces) into this machine's perf dir (`$WARDEN_HOME/perf/<id>`, so `warden perf report <id>` / `query` / `diff` read it here) or `--out`. Fetch before you release: the host sends a session only to whoever holds its device → `{ host, session, dir }`. The session names whoever held the device when it began only by hash (`target.holderTag`).

A spec process reaches a host's device the same way when `WARDEN_HOST` (its name) and `WARDEN_HOST_DRIVER` (JSON argv of the ssh command that serves the driver) are set.

## What the granted key can do

The grant is a forced command in the host's `~/.ssh/authorized_keys`: `command="<warden> __host-serve --key SHA256:…",restrict,port-forwarding,permitopen="192.0.2.1:9",permitlisten="127.0.0.1:*" <key>`. No `-L` reaches anything (TCP or Unix socket); `-R` listens only on `127.0.0.1` (dev --host binds `127.0.0.1:<port>`; a bare `-R <port>:…` is refused). A grant made before this is re-written by `warden host grant` again. authorized_keys cannot limit a remote Unix-socket `-R`: set `AllowStreamLocalForwarding no` in the host's sshd (`host attach`'s sshd already does, with `AllowTcpForwarding remote`, `PermitListen 127.0.0.1:*`, `PermitOpen none`). Whatever the laptop asks for arrives in `SSH_ORIGINAL_COMMAND` and runs only if allowed (as an argv, never a shell):

Every served command takes only the flags listed here (an allow-list per command, checked before anything runs): any other flag, a flag given twice, a short flag or a value outside its rule exits 2 with `refused: …`.

| Allowed | Flags it takes | Notes |
|---|---|---|
| `version --json`, `ls --json`, `doctor [--leases] --json` | as shown | `ls --hosts`, `doctor --fix` / `--fetch-helper` refused |
| `claim <ios\|android> --json` | `--idempotency-key`, `--ttl`, `--label`, `--profile`, `--runtime`, `--count` / `--max` (1-8), `--wait` (≤30m) / `--no-wait`, `--priority interactive\|high\|normal\|low` | `--remote`, `--host`, `--view`, `--adopt`, `--physical`, `--serial`, `--udid`, `--headless`, `--slim`, `--biometrics`, `--camera` refused. `--ttl` is clamped to `WARDEN_REMOTE_TTL_MAX` (host env, default `10m`), never below `60s`; no `--ttl` = `WARDEN_REMOTE_TTL` on the host (default `90s`), clamped the same |
| `heartbeat <lease id…> --json`, `release <lease id…> [--shutdown] --json` | lease ids only | the session selector, `--mine`, `--label`, `--udid`, `--bad` refused; a lease id held by another owner refused |
| `__driver-serve --lease <id>` | `--lease` | the driver of the caller's own device lease, on stdio |
| `__device-stream --lease <id> [--ice auto\|lan\|turn] [--ice-servers <json> \| --ice-servers-stdin] [--watch] [--fps <1-120>]`, `__device-stream --check` | as shown | live WebRTC video of the caller's own device lease, or the one `warden view` picked (`WARDEN_VIEW_LEASE`, which it sets on its local child; ignored under `__host-serve`) (what `warden view` runs): `warden-stream`'s NDJSON signalling on stdio plus `screen` / `input-error` lines, viewer input applied as live touch and driver calls (or refused as `input-error`); `--ice-servers-stdin` reads `{"t":"config","iceServers":[…]}` as the first stdin line; `--watch` refuses all input; `--ice turn` = relayed pairs only and needs TURN servers (stdin, `--ice-servers` or the env), else exits 2 (`warden view --ice turn` fetches warden cloud's and passes `--ice turn --ice-servers-stdin`); `--check` names the publisher the host would run |
| `__host-recv … --json` | the content hash, the build's file name (one path segment) and the check switch | an app build as a tar on stdin, named by its content hash: unpacked into the host's uploads only if its content matches; `app ensure` asks first whether the host has it |
| `port claim … --json`, `port release [--lease <id>] [<port>…] --json`, `port ls --json` | `port claim`: `--from` (≥1024), `--span`, `--count`, `--ttl` (clamped as for `claim`), `--label` | the host end of `dev --host`'s forward; `port release --force` / `--mine` refused |
| `perf <sub>`, `golden ls\|ensure`, `builds ls`, `capacity`, `queue` (text or `--json`) | `golden`: `--platform`, `--profile`, `--runtime`. Device-bound `perf`: `--lease`, `--app`, `--timeout` plus the subcommand's own capture flags | `host run`; see above. `perf js` / `react` / `heap snapshot --metro`, `perf crashes --dsym`, `perf native --analyze`, `perf tools install --yes`, `perf query --rerun`, `perf heap diff` refused. `perf report` / `query` / `diff` take full session ids (never `latest` or a prefix) of sessions the caller started there (the session records its owner: machine id, user, org); `perf ls` only with `--devices` |
| `__host-send --perf <id>` | `--perf` (a full session id) | a perf session's files as a tar (`host fetch`), only for a session the caller started on that host and only while they hold its device |
| `__host-tunnel --port <p> --lease <id> --json` | as shown | the far end of `dev --host`'s `ssh -R`: checks Metro answers through it, holds the caller's port lease until the ssh closes, then releases it |

Commands that arrive through the relay (`host uplink`) also always run with `WARDEN_CAPACITY=on`: the host's capacity budget gates every relay claim, whatever the host's own env says. ssh sessions keep the host's setting.

**Runner policy** (set by an org admin in the web app, sent by the relay, stored on the runner; applies to `claim` by relay callers only, never to local or ssh callers; none received = no extra caps):

| Policy | A relay caller's `claim` |
|---|---|
| `maxDevices` | a hard cap: counts sims/emulators leased by relay callers on the runner, checked in the same step that takes the lease, so two claims racing for the last place never both get it; at the cap the claim waits out its `--wait`, then `NO_CAPACITY[cpu-budget]` (exit 7). The lone-device rule never overrides it (a cap of 0 holds) |
| `maxMemPct` / `maxCpuPct` | new boots are held while the runner's 3-sample measured average is over the ceiling (reusing a booted device still works); `--wait` out = `NO_CAPACITY[memory-pressure]` (RAM) or `NO_CAPACITY[host-load]` (CPU) |
| `exclusive` | refused at once (exit 2, `this runner is exclusive and another user is using it now`) while another user holds a device there or has a claim queued ahead of yours; your own other laptops do not count |

Of the other relayed commands only `golden ensure` can boot or create a device (`perf` takes no `--claim`; `__driver-serve` / `__device-stream` need your own live lease): while the runner sets any of the four limits, a relay caller's `golden ensure` is refused (exit 2, `this runner has runner limits set …`), since a golden build boots outside any lease. With no limit set, and for local and ssh callers, it builds as before.

A paused runner is the relay's doing: it refuses new dials and ends live channels; the uplink stays connected.

Anything else exits 2 (`refused: …` on stderr). The owner on the host is `{kind: "host", machineId, user}` from the grant, or `{kind: "host", machineId, user, org}` from the identity the relay vouches for, never from a flag or env the laptop sends. Two owners are the same only when every field matches: same machine id with another user, or another org, is another owner, and an owner without `org` (an ssh grant, an older relay) never matches one with it. Every session of one user on one laptop is one owner there, so `WARDEN_MAX_PER_OWNER` counts per laptop and user. Host leases carry no pid: they live by heartbeat + TTL only. Leases taken before this rule keep working for the owner that took them and nobody else.

`ls --json` over `warden host` marks each lease `mine: true|false`; another owner's lease shows `owner: {kind: "other", id: "<12 hex>"}` (a short hash that stays the same for that owner) and no `pid`, never their user, machine or org id. Every other message or `--json` field that names another owner through `warden host` (`device_foreign`, a port leased by someone else, a build lock wait, `queue`, `port ls`, `doctor --leases`, the holder in a `perf react` or `perf start` `session_active`) uses the same `other <hash>`, and `queue` and `doctor --leases` (a `dead_queue_row` finding) leave out the pid of another owner's queue row; run on the host itself, they show the full owner and pid.

On the host (a person): `warden host grant --key <pub line | .pub file> [--machine <id> --user <name>] [--authorized-keys <file>] [--warden <path>] [--replace] [--json]` (one key per machine id: another key for a granted id exits 1 unless `--replace`, which revokes the old key; `host setup` and `host attach` replace) · `warden host revoke --key <SHA256:… | pub | .pub>` · `warden host grants [--json]`.

## ssh

Every call is `ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$WARDEN_HOME/hosts/<name>.known_hosts -o ForwardAgent=no -o ForwardX11=no`, keepalives every 15 s, one shared connection per host (`ControlPersist=60s`). A host with no inbound port: `--jump <bastion>` or `--proxy-command` (`cloudflared access ssh --hostname %h`, `tailscale nc %h %p`).

## Errors

| Code | Exit | Meaning |
|---|---|---|
| `HOST_UNREACHABLE` | 12 | ssh could not connect (network, sshd off, proxy / jump) |
| `HOST_AUTH` | 13 | key refused, or the host key changed (re-pin: `host add <name> --host-key …`) |
| `HOST_VERSION_SKEW` | 14 | the host runs another warden version: `warden host setup <name>` |
| `HOST_UNKNOWN` | 15 | no host by that name: `warden host ls` |

Rows 140-151 in troubleshooting.md.
