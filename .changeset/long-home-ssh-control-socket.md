---
"@delacour/warden": patch
---

- `warden host` commands work with a long `WARDEN_HOME` (or a long account name). They failed with exit 12 `HOST_UNREACHABLE` and ssh's `too long for Unix domain socket`. When `$WARDEN_HOME/hosts/cm` is too long for a socket, the shared ssh connection keeps it in `/tmp/warden-<uid>`, a directory only you can enter.
