---
"@delacour/warden": patch
---

- `warden view`, `warden host attach` and `warden claim --remote --view` print their `--json` document on one line, the first on stdout, as they keep running after it.
