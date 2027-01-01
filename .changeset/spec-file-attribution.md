---
"@delacour/warden": patch
---

- `warden e2e` records each test under its own spec file when the project uses warden's built-in copy of `@delacour/warden-e2e`. Results were recorded under an internal file, so the report listed no tests and one failure marked every spec on that device as failed.
