---
"@delacour/warden": minor
---

- `warden host enroll` sets up a Linux machine, or a Windows machine inside WSL2, as an organization runner. These run Android emulators only, and `warden view` shows their devices as screenshots, not live video.
- On Linux the background service is a systemd user unit (`~/.config/systemd/user/nz.co.warden.host-uplink.service`) that starts at boot. `warden host service --json` gives `{ unit, state }` there. Without a systemd user session, `warden host enroll` says what to do before it uses the code.
- `warden host doctor` on a Linux runner warns when the Android emulator or KVM is missing, when the service does not start at boot, and when nothing keeps a WSL2 distro running. `warden doctor --json` also says the machine's `os`, so `warden host doctor <name>` does not ask a Linux host for Xcode.
- `warden claim ios` on a runner that is not a Mac exits 7 (`no-runner`), and `--host auto` skips those runners for iOS.
- Installing warden on Windows itself says to use WSL2.
