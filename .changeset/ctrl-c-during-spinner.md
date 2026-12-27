---
"@delacour/warden": patch
---

- Ctrl-C works while a spinner shows. In a terminal it could do nothing until the step ended: `warden claim ios --view` on a runner that dropped off Tailscale held the terminal for minutes.
- Ctrl-C during `warden claim --host` gives up the lease on this computer first, then says it is releasing on the host. A second Ctrl-C stops waiting for a host that no longer answers; the lease expires there within 90 s.
- An interrupted `warden claim --host` no longer says `released on <host>` when the host could not be reached.
