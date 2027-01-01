---
"@delacour/warden": patch
---

- An upload to a remote runner, or the runner's own connection, is far less likely to drop with `the relay closed the connection before the command ended (1002)` when macOS runs short of network memory in the middle of a large write. warden now writes at most 40 KiB at a time, which macOS almost always takes whole or not at all.
