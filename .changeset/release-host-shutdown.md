---
"@delacour/warden": minor
---

- `warden release` and `warden ui close --release` on a host's device (`claim --host`) now shut the device down on the host by default, as closing its `warden view` does; before, it stayed booted unless you passed `--shutdown` to `warden release`. Only a device warden created or your claim booted is shut down. An iOS simulator warden created is also deleted once shut down (ephemeral sims, the default), so apps and logins on it are gone for the next claim. `--no-shutdown` leaves the device running, with its state, for a quick re-claim. The desktop app's Release does the same. Leases on this machine are unchanged: `warden release --shutdown` stays opt-in.
- `warden ui close --release --json` reports why a host left its device running as a warning (`on the host: …`).
