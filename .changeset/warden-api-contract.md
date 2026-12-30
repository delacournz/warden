---
"@delacour/warden": patch
---

- Requests warden makes to its API, `warden login` to `warden host enroll`, are now built from the API's published contract and checked against it when warden is built (starting a Warden Mac is not yet). No command, flag or message changes.
- A connection to the API that drops while its answer is being read is reported as an error, not a crash.
