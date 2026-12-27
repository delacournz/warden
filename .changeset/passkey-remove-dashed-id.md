---
"@delacour/warden": patch
---

- `warden ui passkey remove <credentialId>` accepts an id that starts with `-`, about 1 in 64 of them. It failed with `unknown option`.
