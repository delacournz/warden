---
"@delacour/warden": patch
---

- The Android device helper's log (`$WARDEN_HOME/android-host/<serial>.log`) and the errors of a device command that fails, times out or loses its shell name the command by its first two words and the length of the rest (`input text <9 chars>`), so text typed with `ui fill` / `fill()` and the links a test opens are not written there.
