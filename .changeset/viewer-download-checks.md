---
"@delacour/warden": patch
---

- `warden view` holds `WARDEN_VIEWER_URL` to the same rule as `WARDEN_HELPER_URL`: `https:`, `http://localhost` / `127.0.0.1`, or `file:`; anything else is refused before a download starts.
- The downloaded viewer tarball is unpacked only when it holds nothing but files, directories and symbolic links that stay inside it, and can be read through to its end; the unpacked tree is checked again before it replaces the old copy. Files keep their packed modes, less setuid, setgid, sticky and group / other write.
