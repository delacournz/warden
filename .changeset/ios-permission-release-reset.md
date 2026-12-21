---
"@delacour/warden": patch
---

- `warden release` (and gc) now put iOS app permissions back: each app the lease granted or denied a permission to is reset. Before, `warden ui permission` grants outlived the lease.
