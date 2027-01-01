---
"@delacour/warden": patch
---

- `warden view` and `claim --host … --view` reconnect when warden's relay restarts or the network drops for a moment. The view waits about 35 seconds (up to two minutes if the network gives no answer at all) for the runner and opens the stream again, instead of ending. The lease is kept.
