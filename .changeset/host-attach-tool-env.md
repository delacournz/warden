---
"@delacour/warden": patch
---

- `warden host attach` hands the served warden the attaching shell's `PATH`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `JAVA_HOME` and `DEVELOPER_DIR`. Before, sshd's bare environment hid `adb` and `emulator`, so every `warden claim android --host <name>` on an attached host failed with ``Executable not found in $PATH: "adb"`` while `warden host doctor` passed. Run `host attach` from a shell where `adb devices` works; nothing else from that shell (tokens, session ids) is copied.
