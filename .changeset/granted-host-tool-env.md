---
"@delacour/warden": patch
---

- Android works on a host reached with `warden host setup` or `warden host grant`: a grant saves the host shell's `PATH`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `JAVA_HOME` and `DEVELOPER_DIR` (nothing else) and the laptop's ssh commands run with them.
- With neither `ANDROID_HOME` nor `ANDROID_SDK_ROOT` set, warden finds `adb` and `emulator` in the default SDK directory (`~/Library/Android/sdk` on macOS, `~/Android/Sdk` on Linux) when the tool is not on `PATH`.
- The runner service `warden host enroll` installs also gets `JAVA_HOME`.
- With neither variable set, Android quick-boot snapshots and `--biometrics` claims work from an SDK in that default directory.
