---
"@delacour/warden": patch
---

- Specs run on Bun 1.5: its built-in `expect.soft` no longer stops every spec from loading with `Attempting to change access mechanism for an unconfigurable property`. `expect.soft` from `@delacour/warden-e2e` keeps working as before.
