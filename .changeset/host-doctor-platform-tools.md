---
"@delacour/warden": minor
---

- `warden host doctor <name>` reports `ios` and `android` checks, in text and `--json`: whether the host has `simctl`, `adb` and `emulator`.
- A missing tool is a warning that names it and says which platform's claims will fail there. The exit code stays 0.
