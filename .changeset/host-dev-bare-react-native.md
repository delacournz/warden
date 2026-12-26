---
"@delacour/warden": minor
---

- `warden dev --host` runs a bare React Native app: Metro here is `react-native start`, and the app on the host's device loads from it. iOS is relaunched with the Metro location.
- On Android the forward is on the host's port 8081, the only one a debug build on an emulator dials, so one bare Android session fits on a host. A taken 8081 is an error that says so.
