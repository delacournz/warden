---
"@delacour/warden": minor
---

- Closing `warden view` (the window, or Ctrl-C) on your own host lease now releases it, on the host and on this machine, just as `warden release` does. It says `released <id> here and <remote id> on <host>`. If the host can't be reached, the note says so and the lease ends there within its remote TTL (`WARDEN_REMOTE_TTL`, 90 s without a heartbeat). `--keep` keeps the lease as before; an agent that opens the view for a person and keeps using the device afterwards should pass it. A viewer that crashes (non-zero exit or an error event) exits 1 and keeps the lease. Leases on this Mac, and another terminal's lease viewed by id, are still kept.
