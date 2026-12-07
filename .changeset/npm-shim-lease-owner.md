---
"@delacour/warden": patch
---

- From a shell, an npm-installed `warden` now owns leases as that shell, as a source or release-binary install does. Before, each call's owner was the npm wrapper process, a new one every time, so a `warden claim` followed by `warden ui open` (or `view`, `release`) on a host device was refused as `device_foreign`, and a local user lease lived only as long as the claim command.
