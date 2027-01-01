---
"@delacour/warden": patch
---

- `--host <name>` says when the local host record `<name>` points to a runner that is gone, instead of `no such runner, or you do not have access`, and names the command that fixes it: `warden host rm <name>` (the next `--host <name>` then finds a new runner of that name), or `warden host add <name> --cloud --host-id <id>` when several runners share the name. The exit code is still 15 (`HOST_UNKNOWN`), and warden never moves a record to another runner on its own.
