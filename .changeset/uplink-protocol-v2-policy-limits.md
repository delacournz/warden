---
"@delacour/warden": minor
---

- `warden host uplink` now dials the relay the runner was enrolled with (no `--api`, no `WARDEN_HOST_TOKEN`: the credential comes from the enrolment, or `--token-file`), and, when the Mac is not enrolled or its credential cannot be read, prints one `not starting` line with the fix and exits 0, so the LaunchAgent does not keep restarting it.
- The uplink speaks relay protocol 2: it says `hello`, reports a status every 15 s (capacity, queue and measured RAM/CPU as counts only), and stores the runner policy the relay sends.
- Relay callers' `claim` follows the runner policy: a hard device cap (checked in the same step that takes the lease; waits, then `NO_CAPACITY[cpu-budget]`), RAM and CPU ceilings that hold new boots (`NO_CAPACITY[memory-pressure]` / `NO_CAPACITY[host-load]`), and exclusive use (refused while another user holds a device or has a claim queued first). Local and ssh callers are not affected.
- A relay caller's `golden ensure` is refused (exit 2) while the runner sets any policy limit, since a golden build boots outside any lease; a relay caller's `claim` there starts no background `gc` either.
- The uplink refuses a channel from another organization, an over-long command, and more than 32 channels per runner or 8 per user, on that channel only; each channel runs in its own process group and is killed whole when it ends.
- A final relay close (credential refused or revoked, replaced by another uplink, session ended) exits 0 with what to do, and the LaunchAgent restarts the uplink after a crash only.
- `warden host doctor` on a runner shows when the uplink last sent a status.
