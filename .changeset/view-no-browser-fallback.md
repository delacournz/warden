---
"@delacour/warden": minor
---

- `warden view` and `claim --view` no longer open a web browser by themselves. When the live view can't connect, or there is no desktop viewer for the machine, they say why, exit 1 and keep the lease. `warden view --browser` still opens the screenshot page, which is how to view devices on a Linux or Windows runner.
- The Warden dashboard shows why a device window could not open.
- A warden run from source opens the newest desktop viewer already downloaded, when it is newer than the last release's.
- A hosted device's viewer that can't start is an error with the reason, instead of a crash.
