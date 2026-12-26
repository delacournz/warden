---
"@delacour/warden": patch
---

- `warden host enroll` checks that the relay accepts the new runner credential before it says the Mac is enrolled. Refused: nothing is kept, no service is started and it exits 1, saying how to start over. When the relay cannot be asked, the credential is kept, the service starts and a warning says so. `--json` adds `verified`.
- An enrollment that fails after the code may have reached the server says the code may be spent and what to do next.
