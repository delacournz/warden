---
"@delacour/warden": patch
---

- A runner that was unenrolled, removed in the web app and enrolled again under the same name works at once from laptops that used it before. `warden claim --host <name>` and every other host command failed with `no such runner, or you do not have access` until `warden host rm <name>`. The laptop now moves its saved host to the new runner, in the same organization only, and says so.
