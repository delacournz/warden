---
"@delacour/warden": patch
---

- A spec run on a warden host's device no longer runs `simctl` or `adb` on your machine for that device. It prints one line saying native logs and crash reports are not collected there.
