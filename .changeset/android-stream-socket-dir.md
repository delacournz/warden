---
"@delacour/warden": patch
---

- The Android screen stream's socket (`wand-<serial>.sock`) is bound in warden's per-user socket directory (`/tmp/warden-<uid>`, owner-only) instead of the shared temp directory. A stream whose socket directory belongs to another user fails with `E_IO` naming it.
