---
"@delacour/warden": patch
---

- Read the provider, operating system, architecture and instance state a runner reports in the organization's runner list. A value from a newer server is kept as `unknown` instead of dropping the runner.
