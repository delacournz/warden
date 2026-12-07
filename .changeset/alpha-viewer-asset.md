---
"@delacour/warden": patch
---

- `warden view` on an alpha prerelease (`@delacour/warden@alpha`) downloads the desktop viewer like a stable release does, instead of falling back to the browser page: every alpha prerelease now carries `warden-viewer-darwin-arm64.tgz`, `warden-viewer-darwin-x64.tgz` and `warden-viewer-win32-x64.tgz`, listed in its `SHA256SUMS`. Alpha viewers are unsigned; `warden view` downloads and opens them itself, so Gatekeeper does not block them (#333).
