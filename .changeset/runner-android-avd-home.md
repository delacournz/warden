---
"@delacour/warden": patch
---

- The uplink service (the LaunchAgent, and the systemd user unit on Linux) now keeps `ANDROID_AVD_HOME` from the shell that installs it, so a runner whose AVDs are outside `~/.android` finds them.
