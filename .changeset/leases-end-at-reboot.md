---
"@delacour/warden": minor
---

- A lease ends when the machine restarts. A lease taken in an earlier boot is stale at once: `warden ls` shows it so (`--json`: `endedByReboot: true`), a heartbeat does not renew it, and the next claim reuses its simulator instead of creating another. A lease on another host's device or a hosted device is not ended: that device did not restart, so the lease can still be renewed and released. Leases written by an older warden keep the TTL rule.
- New `warden release --all [--shutdown] [--json]` releases every lease on the machine, whoever holds it, and lists who held each. It is for a machine with no other users, such as a runner at boot, and is refused over `warden host run`.
- An expired lease on another host's device or a hosted device is now released there too, and the device shut down, instead of running (and being billed) until its own timeout. The next claim starts this in the background; `warden gc` and the start of `warden host uplink` do it as well. A host or service that cannot be reached is tried again for a day, then given up. The same now goes for `warden release` (and closing a `warden view`, `warden ui close --release` or a run on a host) when the other side cannot be reached, and for a lease lost because its host was unreachable: the lease is freed here at once and the release is sent later, with `--no-shutdown` kept. `WARDEN_BACKGROUND=0` leaves it to `warden gc`.
- `warden release --udid` and `warden heartbeat --udid` also find a lease on another host's device or a hosted device. A device on this machine with the same id wins.
- A repeat `warden claim --host` with the same `--idempotency-key` no longer gets back a lease that is being released at that moment.
- `warden host uplink` (the runner service) clears the leases of earlier boots before it takes its first claim and logs how many. Leases of the current boot, and leases on other hosts' or hosted devices, are kept.
