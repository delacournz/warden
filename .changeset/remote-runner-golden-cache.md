---
"@delacour/warden": patch
---

- The warden skill's hosts reference says the example `remote-runner.yml` workflow keeps its golden simulator in the Actions cache: a later run on the same Xcode and runtime restores it (about 40 s) instead of building it (about 7 minutes).
