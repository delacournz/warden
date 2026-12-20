---
"@delacour/warden": minor
---

- A perf session started through a host records who started it (machine id, user and org). Over a host, `perf report`, `perf query`, `perf diff` and `warden host fetch … perf` read only the caller's own sessions; a session started on the host itself has no owner and is refused.
