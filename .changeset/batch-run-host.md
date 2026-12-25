---
"@delacour/warden": minor
---

- `warden batch --host <name|auto>` and `warden run --host <name|auto>` claim devices on a warden host and run your command here against them: jobs get `WARDEN_HOST`, `WARDEN_HOST_DRIVER` and `WARDEN_UDID` (`{udid}` in `batch`), and both sides are released on exit.
- `--app` sends and installs the project's `simulator` build (or `--kind release`, or a `--variant`) on each of the host's devices first; dev builds, which need Metro, are refused.
- Flags and preset settings a host run can't honour (`--port`, `--serve`, `--record`, `--adopt` and others) are refused before anything is claimed.
- A host run, `warden e2e --host` included, queues on the host at the same priority as here: `--priority`, `WARDEN_PRIORITY`, or the command's default (`batch` and `e2e`: `low`).
