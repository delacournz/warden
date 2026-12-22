---
"@delacour/warden": patch
---

- The warden skill's hosts reference now says a runner at its device cap holds a `claim --host auto` in its queue, ending `NO_CAPACITY[cpu-budget]` (exit 7) when `--wait` runs out; only an exclusive runner another user is using refuses at once (exit 2).
- The warden skill's hosts reference now says `warden host add <name> --cloud` replaces a host already called `<name>`, ssh or not, so a runner whose name an ssh host holds is recorded under another name with `--host-id <id>`.
