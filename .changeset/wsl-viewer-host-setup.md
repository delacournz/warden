---
"@delacour/warden": minor
---

- `warden view` works from WSL2 on x64: it downloads the Windows viewer (`warden-viewer-win32-x64.tgz`, checked against `SHA256SUMS`) to `%LOCALAPPDATA%\warden\viewer\<version>\` on the Windows drive and runs `warden-viewer.exe` through WSL interop. WSL is detected from `WSL_DISTRO_NAME` / `WSL_INTEROP` or a `microsoft` kernel. Plain Linux still falls back to the screenshot page, and its message now says that WSL2 works.
- `warden view` waits 15 s instead of 5 s for a direct path on the viewer's first launch after its download, because Windows may scan the new `.exe` or ask about the firewall before ICE can finish.
- `warden host setup` no longer needs a logged-in `gh`. When `gh` is missing or not logged in, it downloads the host's binary from the public GitHub release over HTTPS, checked against `checksums.txt`. If both downloads fail, the error names each attempt and suggests `--binary`.
