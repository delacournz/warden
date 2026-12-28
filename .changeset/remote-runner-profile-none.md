---
"@delacour/warden": patch
---

- The warden skill's hosts reference says how to skip the golden build in the example `remote-runner.yml` workflow: `profile` `none`. An empty `profile` never skipped it, because a dispatch with an empty value gets the default.
