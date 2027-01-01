---
"@delacour/warden": minor
---

- An organization runner updates its own warden when nobody is using the Mac, and restarts its service on the new version. It never ends a running command or takes a held device. On by default.
- An owner or admin can turn this off, or press Update now, on the runner's page in the web app. `warden host auto-update off` on the Mac overrules both; `warden host auto-update` shows where it stands.
- After 24 hours of constant use, or on Update now, members' new claims wait until the devices already held are released, then the runner updates.
- A new version that does not start, or cannot reach the relay, is rolled back and skipped. The version always comes from npm, checked against its sha512: the relay can only say whether and when to update.
- `warden host doctor` on a runner shows its updates. `warden host doctor <name>` no longer fails when an organization runner is on another version than the laptop; it shows both.
- A runner needs one last `warden update` by hand to get this.
