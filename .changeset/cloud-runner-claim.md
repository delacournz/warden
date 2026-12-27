---
"@delacour/warden": minor
---

- `warden claim ios|android --host cloud` starts a cloud runner when none is running, waits for it (`--wait`, default 5 minutes) and claims on it. It needs a paid plan and a cloud workspace your organization has connected.
- `cloud` is now a reserved host name: `warden host add cloud` is refused. A host you already have by that name keeps working.
- `--host auto` uses your own runners before cloud ones and never starts one. A runner is only picked when its operating system fits the platform.
- `warden host ls` shows cloud runners with their state and the time they have left.
- A cloud runner that could not start says why: `cloud-ios-1 failed to start: <reason>`, instead of sending you to the web app.
