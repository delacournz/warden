---
"@delacour/warden": minor
---

- Closing `warden view` (the window, or Ctrl-C) on your own host lease now releases it, on the host and on this machine, just as `warden release` does. It says `released <id> here and <remote id> on <host>`. If the host can't be reached, the note says so and the lease ends there within its remote TTL (`WARDEN_REMOTE_TTL`, 90 s without a heartbeat). `--keep` keeps the lease as before; an agent that opens the view for a person and keeps using the device afterwards should pass it. Only a window you close yourself releases it. If another `warden view` opens the same device, the first view closes with `another warden view opened <device>; this one closed and lease <id> is kept`. A viewer that crashes or reports an error exits 1 and keeps the lease; this includes the viewer's window process dying after it opened. Leases on this Mac, and another terminal's lease viewed by id, are still kept.
