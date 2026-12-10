---
"@delacour/warden": minor
---

- Closing `warden view` (the window, or Ctrl-C) on your own host lease now releases it, on the host and on this machine, just as `warden release` does. It says `released <id> here and <remote id> on <host>`. If the host can't be reached, the note says so and the lease ends there within its remote TTL (`WARDEN_REMOTE_TTL`, 90 s without a heartbeat). `--keep` keeps the lease as before. Leases on this Mac, and another terminal's lease viewed by id, are still kept.
