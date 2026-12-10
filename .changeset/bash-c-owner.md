---
"@delacour/warden": patch
---

- `bash -c "warden claim … && warden view"` (and any other `warden` command run last in a `bash -c` / `sh -c` list) now finds the lease the same shell just claimed. bash runs that last command in its own process, so `warden` used to look up leases under the shell's parent and reported `no device lease of this terminal's to pick`. `warden port release --mine` gets the same fix. A bare lookup still never takes another terminal's lease.
