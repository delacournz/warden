---
"@delacour/warden": patch
---

- `warden host service start` and `warden host enroll` wait up to 3 seconds for the uplink service to come up before they print its state. A service that had just restarted was reported as `not running (last exit 0)`.
