---
"@delacour/warden": patch
---

- `warden host fetch <name> perf <id>` checks the host's tar as it arrives, as a host checks an uploaded build: a link, a special file, a name outside `<id>/`, or more than 4 GiB / 100,000 entries is refused. A refused fetch writes nothing and leaves an earlier copy of the session in place.
