---
"@delacour/warden": patch
---

- The iOS simulator's live stream socket is owner-only (`0600`) from the moment its file is created, not only once it is listening.
