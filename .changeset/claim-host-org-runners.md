---
"@delacour/warden": minor
---

- Signed in, `claim --host <name>` (and `host run`, `host doctor`, `host fetch`) finds your organization's runner of that name on its own: no `host add --cloud` first. A local ssh host of the same name still wins, with no API call; `host ls` shows both. A name no runner has lists the runners you can use (exit 15); not signed in says to run `warden login`.
- `claim --host auto` picks an online runner for the platform: not blocked, most free device slots, then lowest RAM use, then name. When none can take the device it says why for each runner and exits 7.
- `claim --host <name|auto> --view` claims on the runner, opens the device in the viewer and releases the lease when the viewer closes or on Ctrl-C. `--view` alone still needs `--remote` or `--host`.
- Relayed commands now dial the relay address the API lists for each runner, never one built from the API address, and refuse an address that is not `wss://` (or `ws://` to localhost). A host recorded by an older version is looked up again on first use.
- Relay failures (`claim`, `host run`, `host fetch`, `host doctor <name>`) print one fixed line each, with exit 15 for no access, 13 for an expired session and 12 otherwise, and no ssh hint: runner offline, runner paused, no such runner or no access, session expired (`warden login`), the relay's own refusal, relay unreachable (retried, and said to be retryable), relay restarting (tried once more), and connection closed mid-command; a relay error this version does not know shows the relay's own message. A runner's own refusal is passed through unchanged with exit 2.
- `host ls` lists your organization's runners after the local hosts, marked relayed, with their status; `--json` adds `runners` (and `runnersUnavailable` when they cannot be listed). `host add auto` is refused: `auto` is reserved. `host add --cloud` now also keeps the runner's relay address.
- `host doctor` on an enrolled runner always shows when the uplink last sent a stat (an `uplink` check, failing once the runner would show offline), also for a runner enrolled with `--no-service` or off macOS; a LaunchAgent that is not installed is now a warning, not a failure.
