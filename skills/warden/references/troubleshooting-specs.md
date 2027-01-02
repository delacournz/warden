# Troubleshooting: specs, suites, recording and Metro

**Read this when** `warden e2e`, `record`, a suite config, `--serve` or Metro fails.

**Contents:** Symptom to fix (rows 6-7, 10, 19, 26-31, 33-39, 44-46, 61, 116) · Metro ownership · Version mismatch

Row numbers are stable across files. `troubleshooting.md` says which file holds a number, and has the exit and error code lookup.

## Symptom to fix

| # | Symptom | Cause | Fix |
|---|---|---|---|
| 6 | `port <p> is served by <dir>, not this worktree` | A foreign Metro owns the port | Stop that Metro or let warden pick another port. Never start Metro by hand |
| 7 | `device_mismatch` | Two devices on one Metro | The runner pins by `WARDEN_DEVICE_NAME`; set it by hand when running manually |
| 10 | App back at Welcome mid-test | Native crash | Read `~/Library/Logs/DiagnosticReports/<app>-*.ips` |
| 19 | Preload exits 2 with a version message | `warden` and `@delacour/warden-e2e` are lock-step | `bun add -d @delacour/warden-e2e@<warden version>` |
| 26 | `record stop` exits 1 `verify_failed` | The generated spec failed on the device (missing wait, wrong state, secret unset, FIXME) | File and journal are kept. Read `screen-at-failure.txt` in the printed `verify/<ts>/` dir, fix the app or `record undo` + redo, `record stop` again |
| 27 | `verify_unavailable` | No suite found, several suites, or the runner could not start | `--suite <name>` (or fix `warden.config.ts`), or `--no-verify`; journal kept |
| 28 | `target_exists` / `recording_active` / `no_recording` | Spec or helper already there; a recording already open on this device; none open | `--overwrite` or `--to <other>`; `record stop`/`cancel` first; `record start` first. `--force` is not the fix |
| 29 | Spec says `set WARDEN_UI_SECRET_<NAME>` | A `fill --secure` step reads its secret from env | Export it for the run (suite `env`); at record time export it before `fill --secure` |
| 30 | `record use` exits 1 `use_failed` / `helper_missing` | The helper failed on the device (its prerequisite does not hold, a missing wait); or the module / export is not where `<module#fn>` says (module is relative to the cwd) | Nothing was recorded. Read the printed `screen-at-failure.txt` under `$WARDEN_HOME/ui/<udid>/use/<ts>/`, bring the device to the helper's prerequisite, run `record use` again |
| 31 | `record stop` config has `entries: []` and a "fill by hand" hint | Release build (route capture needs a dev client's React DevTools hook through Metro), no `routerRoot` on the suite, or 3 failed route reads in a row ended capture | Record against a dev client (`warden dev`, `ui open --metro`); set `routerRoot` in the suite; or write `entries` by hand. warden never edits `warden.config.ts` |
| 33 | `several e2e suites — name one (…)` / `no e2e suite "x"` / `no e2e suites in warden.config.ts and no e2e/ specs … run warden init` | `[suite]` is optional only with one suite; with none configured the default suite needs an Expo app with `e2e/` | Name the suite, or `warden init` |
| 34 | `suite "x" runs on ios and android — pass --platform` | The suite sets no `platform` | `--platform ios\|android`, or set `e2e.<suite>.platform` |
| 35 | `--all and --specs are exclusive`, `--all / --specs select without a diff — drop --files`, `--specs matched no spec` | Selection flags clash, or the ids/globs match nothing | Use one of them, drop `--files`; list ids with `warden e2e <suite> --all --dry-run` |
| 36 | `--passes N needs isolate "spec"` (flag or suite) | `isolate: device` reruns a whole shard, so it cannot repeat per spec | `isolate: "spec"` in the suite (the default once `passes > 1`), or drop `--passes` |
| 37 | `--install-mode / --reset-keychain need an app to install, but suite "x" has no app`; `--reset-keychain needs --install-mode` | The suite installs nothing, or the keychain reset has no mode | Set `e2e.<suite>.app` or pass `--app`; add `--install-mode clean\|reinstall`. Refused before any device is claimed |
| 38 | `--devices needs e2e.<suite>.devices` / `--devices: no leg "x" (…)` | The suite has no `devices` legs, or the profile is not one of them | Use a profile listed in the error, `default`, or `all`. `--profile` / `--count` replace the legs |
| 39 | Config load fails: `slim is iOS-only`, `slim: <unknown id>`, `serveReady needs serve`, `devices replaces profile / count`, `at least one device leg must be a default one`, `passes > 1 needs isolate "spec"`, `e2e.<suite>.warmRunners was removed` | Suite schema (unknown keys are errors too) | Fix the key named in the message; `warmRunners` is now `warmDrivers`; slim ids come from `warden sim profiles` |
| 44 | `--kind and --variant can't be combined` / `--dev and --kind can't be combined` / `--kind / --dev and --variant can't be combined` | The kind picks the whole build; a variant is the old kind-less build | Drop one. Suite: `app: { kind }` or `app: { variant }`, not both |
| 45 | `warden e2e` ignores the suite's `metro` block (specs skip dev-client checks, no `WARDEN_METRO_URL`) | `metro` applies only with `--dev` / kind `dev` since the default build is the repacked simulator one | `warden e2e <suite> --dev`, or pin `app: { kind: "dev" }` in the suite |
| 46 | stderr `warning: fingerprint.include "native+js" of project <p> is ignored by --kind …` | The project's kind-less JS-aware key does not apply to `dev` / `simulator` | Move `fingerprint.jsInputs` to `kinds.simulator.jsInputs`, or drop `fingerprint.include`; `--kind release` keys on JS anyway |
| 61 | A second `warden dev` / `--app` sits on `waiting for the app build…`, showing another run's build output | One local build per checkout + platform at a time: it waits for the running build, mirrors its log, then installs that build. `the <platform> checkout changed since it was fingerprinted (A → B)` = the tree moved while waiting and nothing is cached for the new key | Let it finish. On the error, run again |
| 116 | Specs fail with 404s / stale behaviour, or the run stops with `serve exited (N) before ready` / `serve exited (N) during the run`, and `warden e2e` / `batch` warned `something is already listening on PORT (pid …)` | A server from an earlier run still holds the `--serve` port: this run's serve died at once (`EADDRINUSE`, tail in the error and `logs/serve.log`) while the old process answered `--serve-ready`. warden waits 1 s after the first passing check and fails the run if its own serve exited; a serve that dies mid-run kills the jobs and fails the run (exit 1) | Stop the old process (`lsof -nP -iTCP:PORT -sTCP:LISTEN`) or change the port; read `logs/serve.log` for why serve exited |

## Metro ownership

- `warden dev` owns Metro: it starts it on your leased port and verifies it serves this worktree. Never start Metro by hand. Metro listens on `127.0.0.1` only (`--localhost`; bare RN `--host 127.0.0.1`); `warden dev ios -- --lan` (or `--tunnel`, `--host <h>`) opens it to the network.
- `$WARDEN_HOME` is owner-only (`0700`, `warden.db` `0600`; a looser one is tightened, one owned by another user is an error); warden's unix sockets are `0600`, and one whose path is too long lives in `/tmp/warden-<uid>` (`0700`; a symbolic link or another user's directory there is refused by servers and clients).
- `port <p> is served by <dir>, not this worktree`: another checkout's Metro holds the port. Stop it or let warden pick another port.
- Two devices on one Metro: the runner pins by `WARDEN_DEVICE_NAME`.

## Version mismatch

`warden e2e` and `@delacour/warden-e2e` ship in lock-step. The preload refuses to run on a mismatch and exits 2 with the fix:

```bash
bun add -d @delacour/warden-e2e@<warden version>
```
