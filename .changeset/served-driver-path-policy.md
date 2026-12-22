---
"@delacour/warden": patch
---

- A host's served driver now checks every path a caller sends: `app.install` takes only a build in the host's uploads, `camera` and gpx `location` only files in the lease's staging dir, and `screenshot` never takes a host path (a remote `screenshot` to a path is written on the caller's side). Anything else is `E_BAD_REQUEST`.
- `__host-recv` takes only an uncompressed tar of plain files and directories under the build's name, at most 4 GiB and 100,000 entries, unpacked into a fresh directory and kept only once its hash matches; a refused upload leaves nothing behind.
- `warden app ensure` on a host lease refuses a build that holds a symlink, a hard link, a socket or a device before sending it.
