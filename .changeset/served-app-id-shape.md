---
"@delacour/warden": patch
---

- A host's served driver refuses an app id that does not have its platform's shape (`E_BAD_REQUEST`) on `app.launch`, `terminate`, `uninstall`, `isInstalled`, `isRunning` and `clearData`, as `warden ui` and `warden perf` already do for an id given on the command line.
- Over `warden host`, `port release --lease <id>` takes exactly one lease id: words after it are read as ports, as the host's allow-list checks them.
