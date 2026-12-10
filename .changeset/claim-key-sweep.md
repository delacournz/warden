---
"@delacour/warden": patch
---

- `warden claim --idempotency-key` (and so every `warden claim --host`, which claims on the host with one) no longer leaves its key behind once the claim's leases are released. Every claim and `warden gc` now forget keys whose claim holds nothing, once they are older than the ready timeout (5 min), so `warden doctor --leases` stops reporting a growing list of `stale_claim_key`. A repeat of a key while its claim still holds leases returns the same leases, as before.
