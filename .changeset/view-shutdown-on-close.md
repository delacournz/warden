---
"@delacour/warden": minor
---

- `warden view`: closing the view (window or Ctrl-C) now releases your host lease with `--shutdown`, so the device is shut down on the host when warden created it or your claim booted it; a device someone else booted is left running, and the closing line says which (`released <id> here and <id> on <host>; shut down <device>` or `…; <device> left running (<reason>)`). A failed shutdown is reported, and the lease still counts as released.
- `warden view --no-shutdown` releases the host lease on close but leaves the device running. `--keep` still keeps both. Local leases are never released on close, so never shut down.
- `warden release --shutdown` on a host lease now says what the host shut down (`shut down on the host <udid>`, also in `--json` `shutdown`) and why it left a device running (a note starting `on the host:`).
