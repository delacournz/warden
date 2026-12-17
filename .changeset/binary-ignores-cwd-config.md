---
"@delacour/warden": patch
---

- The `warden` binary no longer reads `bunfig.toml` or `.env` from the directory it is run in. Before, a checkout's `bunfig.toml` `preload` ran inside warden and its `.env` could set any variable warden or the native build it runs reads, for any command run there: `WARDEN_*` (`WARDEN_HOME`, `WARDEN_SIMD`, `WARDEN_HELPER_URL`, `WARDEN_IOS_TEAM_ID`, …) and the Podfile's (`USE_FRAMEWORKS`, `RCT_*`, `projects[].ios.pods.env` names) for `pod install` and the pods cache key. warden's environment is now only what its caller passes: `export` such a variable you kept in a `.env`, or set it on the job. Spec runs and the bundler load the project's `.env*` files as before.
- The repack `jsKey` covers the project's `.env*` files, git-ignored ones included, so a changed `EXPO_PUBLIC_*` value in a `.env` still makes a new repack. A project without `.env*` files keeps its keys; one with them repacks once.
