---
"@delacour/warden": minor
---

- `warden stream --force` also opens a simulator or emulator you hold from another shell. The stream borrows the lease: it never extends or releases it. An agent's or CI job's lease is still refused.
