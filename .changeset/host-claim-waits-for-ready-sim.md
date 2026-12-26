---
"@delacour/warden": minor
---

- `warden claim ios --host`, `warden dev ios --host` and `warden e2e --host` wait until the host's simulator answers a screen read before they go on (up to 4 minutes, with a line saying so). An app launched on a simulator that a slow host had just booted did not always stay up, so the first spec or the first `warden ui open` could find the home screen.
- A device that has not answered in that time is a warning, not a failed claim.
- The wait ends early, with the same kind of warning, when the host's driver refuses the connection 5 times in a row.
- Ctrl-C while `warden claim --host` claims or waits releases what the host leased, there and on your machine, and exits 130.
- Ctrl-C while `warden dev --host` is still coming up stops it cleanly and releases the device. Before, the leases stayed here and on the host until they expired.
- `WARDEN_HOST_WARM=0` skips the wait. `warden e2e --host --no-warm` and a suite's `warmDrivers: false` skip it for that run.
