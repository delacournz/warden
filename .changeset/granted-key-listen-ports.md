---
"@delacour/warden": minor
---

- `warden host grant` lets a key's `ssh -R` listen only on the ports a host leases for `warden dev --host`: `127.0.0.1:8091` to `8122`, one `permitlisten` each, instead of any loopback port. A grant written by an older warden keeps working and is narrowed the next time `warden host setup` or `warden host grant` runs for that key.
- New `warden host grant --bare-android`: the key may also forward port 8081, which `warden dev --host` needs for a bare React Native app on an Android emulator. A later grant of the same key keeps it until `warden host revoke`. `--json` adds `bareAndroid: true`.
- A host leases a served caller's `port claim` only from those ports (8081 and 8091-8122); with all 32 forward ports taken it fails with `no free port`.
- `warden host attach`'s sshd sets `PermitListen` to the same ports. New `warden host attach --bare-android`: the laptop's key may forward port 8081 there too.
- A `dev --host` forward the host's sshd refuses now says what to run (`warden host setup <name>` again, or `--bare-android` on the host's `warden host grant` / `warden host attach` for port 8081).
