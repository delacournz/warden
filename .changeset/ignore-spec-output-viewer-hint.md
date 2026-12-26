---
"@delacour/warden": patch
---

- `warden init` adds `.warden-e2e/`, the folder a spec run by hand writes, to the app's `.gitignore`. It adds the line once and keeps what is there.
- When the released desktop viewer has no executable to run (common with a from-source warden), `warden view` says to set `WARDEN_VIEWER_PATH` and how to build a viewer.
