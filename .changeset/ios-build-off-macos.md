---
"@delacour/warden": patch
---

- `warden app ensure ios` (incl. `--lease <host lease>` from a Linux or WSL laptop) no longer tries a local iOS build off macOS: a miss ends at once with `local iOS build needs macOS: get the build from EAS, or build it on a Mac`, instead of a slow `local build failed`.
- `--kind simulator` off macOS falls back to the release kind (`iOS repack needs macOS (plutil, codesign)`) before bundling or building a base, so EAS can serve it.
