# Troubleshooting: driving with `warden ui`

**Read this when** a tap, fill, scroll, snapshot or ref misbehaves, there is no helper, or a `warden mcp` reply is cut.

**Contents:** Symptom to fix (rows 1-5, 8-9, 11-14, 17-18, 20-25, 126-127, 147) · Helper

Row numbers are stable across files. `troubleshooting.md` says which file holds a number, and has the exit and error code lookup.

## Symptom to fix

| # | Symptom | Cause | Fix |
|---|---|---|---|
| 1 | First tap after launch or navigation ignored | View is in the AX tree before it takes touches | Settle, then re-tap: `warden ui press <t> --settle` then `wait`; in a spec `tap({ until: <what the tap opens> })` re-sends it |
| 2 | testIDs vanish 1-6 s after sign-in; keys go nowhere | iOS "Save Password?" sheet | App under the e2e flag: `autoComplete="off"` + `textContentType="oneTimeCode"`. Spec: `test.use({ systemAlerts: "dismiss" })` or `device.alert("dismiss")`. Never `defaults write` |
| 3 | `--settle` not quiet, or `frontmost_mismatch` | Still animating, or a SpringBoard prompt is up | Warning only. After a relaunch allow 2-7 s. `warden ui alert get` |
| 4 | Settle takes ~2.5 s | Two helpers on one simulator | `warden ui close --udid <udid>`, or kill the stale `warden-simd --udid <udid>` |
| 5 | `reload_failed`, or reload hit other devices | `reload` fell back to Metro's broadcast `/reload` | `warden ui open <bundleId> --relaunch --udid <udid>`, then `warden ui logs start` |
| 8 | "0 of 1 elements", or `ax` fallback after relaunch | Helper's stream is reopening | Wait ~2 s; else `warden ui close --udid <udid>` restarts the helper. `warden doctor` shows `degraded` |
| 9 | Dropped characters | Key pacing too fast, or keys sent while focus was still moving to the field (iOS: first letters lost or moved, `"Hllo"`) | Never lower `WARDEN_SIMD_PACE_MS` / `WARDEN_SIMD_HOLD_MS` / `WARDEN_SIMD_LEAD_MS`; a stubborn field on a loaded host: raise `WARDEN_SIMD_LEAD_MS` (first letters) or `WARDEN_SIMD_PACE_MS` (later ones), then `warden ui close --udid <udid>` so the helper restarts with it (setting any of them also turns off `fill`'s quick first attempt on iOS). `fill` (spec, `warden ui`, specs) and spec `type` / `press` wait for the field to report `focused`; by hand, `press` the field then `is <sel> focused` before `type`. `fill` verifies and retries |
| 11 | Deep link ignored | Opened while the app was settling | `device.openLink(url, { until })` again (example app: `openDeepLink`) |
| 12 | `E_AX_UNAVAILABLE` right after launch | Transient (marked retryable) | Retry the call. `simctl launch` can take >30 s under load |
| 13 | Exit 3 `engine_unavailable` | No `warden-simd` helper | `warden doctor --fetch-helper` (Intel Mac: no helper) |
| 14 | Locator not found | View is not `accessible` | Fix the component (`accessible` + `testID`); inspect with `warden ui snapshot -i` and `warden ui tree` |
| 17 | `open` did not restart the app | `open` attaches to a running app | `warden ui open <bundleId> --relaunch` |
| 18 | Scroll went the wrong way | `scroll` = content direction, `gesture swipe` = finger direction | Use the other verb |
| 20 | Android slow or unsupported | `uiautomator dump` (the server is off or could not start); no args on launch | Deep link instead of `--metro`; ASCII text only without the server. Check `warden ui status` / `WARDEN_E2E_DEBUG=1` for `uiad:` lines; `WARDEN_ANDROID_UIAD=0` forces the dump |
| 21 | Form submitted by `hideKeyboard` (or a covered tap) | the app runs without the injected library, so iOS fell back to Enter (log: `keyboard dismissed with Enter`); with the library `hideKeyboard` resigns the first responder and never submits | Relaunch through warden (`warden ui open --relaunch`) so the library loads; `device.settle()` or tap elsewhere |
| 22 | `logs`/`network` show old output | No collector running | `warden ui logs start`, then act |
| 23 | `E_AX_UNAVAILABLE`: "another UiAutomation client holds <serial> (pid N: ...)" | Android allows one UiAutomation connection per device and Maestro, an `am instrument` run or a `uiautomator` command has it. The dump would only die with `Killed`, so warden names the holder and does not touch it | Stop that process (the message gives its pid and command line) or release the device; warden kills only its own stale `warden-uiad` (`app_process … nz.co.delacour.warden.uiad.Main`). `input`-based taps and keys still work meanwhile |
| 24 | A press right after `fill` on Android is lost | The app was still taking the typed text in | The driver already waits 80 ms of quiet after text and keys; in a spec `device.settle()` before the press |
| 25 | `gesture pinch`/`rotate`/`path` fails `E_UNSUPPORTED`, `reason: helper_outdated` (iOS) | `warden-simd` predates the gesture op | `warden ui close --udid <udid>`, or rebuild: `bun run --cwd packages/e2e native:build` |
| 126 | `stale_ref` (exit 4) from `press @eN` / `fill @eN` right after another action: `@eN (…) is no longer on screen`, `now matches N elements (M before)` or `is under the keyboard` | An input since the snapshot (a fill brought the keyboard up, a press navigated, a scroll moved the list) changed the screen, so the ref was re-checked and could not be placed safely. A ref that only moved is tapped at its new frame without an error | `warden ui snapshot -i` and use the new ref, or an `id=` selector; under the keyboard: scroll it clear (`warden ui scroll down`) or hide the keyboard (`warden ui keyboard hardware`) first. `fill … --settle` (or `press … --settle`) returns fresh refs in the same call |
| 127 | iOS `snapshot` prints `value="<placeholder text>"` on an empty React Native input (no `placeholder=`), or `getByPlaceholder` finds nothing there | The resident `warden-simd` predates placeholder filling: the bridge reader leaves React Native placeholders out, and iOS reports the placeholder as an empty field's value | `warden ui close --udid <udid>` (the next call starts the current helper); `warden doctor` shows which helper runs |
| 147 | A `warden mcp` tool answers `too_large` (`the result is larger than 60000 characters and has no list to shorten`), or its reply has a second block `[warden: output truncated. …]` | A reply over 60 000 chars is cut: strings to 4 000, then lists. `too_large`: the value is one big object with no list (usually `app_eval`) | Narrow the call with the arguments the notice names: `limit` / `since` / `grep` / `tail` (logs), `max` / `depth` / `testID` (`app_tree`), an expression that selects less (`app_eval`). The full console / network history is the `file` the reply names |

## Helper

- `warden doctor` shows helper health. `degraded` means the accessibility guest is present but its last read failed; the next good read clears it.
- No helper (exit 3): `warden doctor --fetch-helper`. Intel Macs have none. It fetches nothing when a helper ahead of `$WARDEN_HOME/simd` exists (env override, next to the binary, source build). A release binary accepts only the tarball whose sha256 it was built with (`helperFetch.checksum` `embedded`; row 138). From a checkout it checks against the release's `SHA256SUMS` and says so on stderr (`checksum` `published`); when its version has no release yet, it takes the latest release's helper and warns.
- Two helpers on one simulator: reads stay correct but settle falls to ~2.5 s. Keep one helper per leased simulator: `warden ui close --udid <udid>` or kill the stale `warden-simd --udid <udid>`.
- A stuck helper: `warden ui close --udid <udid>`; the next call restarts it.
- Android has a helper too, the resident `warden __android-host` (log: `$WARDEN_HOME/android-host/<serial>.log`). If it is stuck, run `warden ui close --serial <serial>`. `WARDEN_ANDROID_HOST=0` drives in-process (slower: each call reopens adb + uiad). If you run from source, `ui close` after editing driver code, because the host only notices a changed `cli.ts`.
