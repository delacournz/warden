---
"@delacour/warden": patch
---

- The `other <hash>` a host shows in place of another owner (`ls --json`, `queue`, `doctor --leases`, refusals) is keyed with a secret the host keeps, so it cannot be matched to a guessed pid, CI run id or machine id. Each owner's hash changes once on upgrade and differs between hosts; a perf session recorded before the upgrade names its device's holder only by the old hash.
