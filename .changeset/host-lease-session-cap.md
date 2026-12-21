---
"@delacour/warden": minor
---

- A host lease that ends without a release can now be a `host_expired` `host_lost` event too (alongside `unreachable` and `remote_gone`); a run holding it stops with `LEASE_LOST`. A hosted Mac's session end caps the lease, with a heartbeat warning 10 minutes before.
