# Troubleshooting

**Read this when** something failed: an error code, an exit code, a row number, or a symptom. Pick the file below, then search it for the message. Every error code with its exit code is also listed at https://warden.co.nz/docs/reference/errors.

**Contents:** Find the file · Code lookup

## Find the file

| Area | File | Rows |
|---|---|---|
| Claims, leases and the boot queue | `troubleshooting-claims.md` | 16, 40, 88-100, 137 |
| Driving with `warden ui` | `troubleshooting-driving.md` | 1-5, 8-9, 11-14, 17-18, 20-25, 126-127, 147 |
| iOS accessibility reads that time out | `troubleshooting-ax.md` | 112-114, 118-119 |
| Specs, suites, recording and Metro | `troubleshooting-specs.md` | 6-7, 10, 19, 26-31, 33-39, 44-46, 61, 116 |
| Builds, installs, pods, goldens and updates | `troubleshooting-builds.md` | 15, 32, 41-43, 47, 67, 115, 121, 123-125, 128, 136, 138-139, 148, 158-159, 161, 164 |
| Device conditions and features | `troubleshooting-conditions.md` | 48-60, 62-66, 101-111, 120, 122, 129-135 |
| Physical phones | `troubleshooting-physical.md` | 68-87, 117, 160 |
| Hosts over ssh | `troubleshooting-hosts.md` | 140-146, 149-150, 157, 162, 165-166, 180-186 |
| Relayed runners and hosted devices | `troubleshooting-runners.md` | 151, 163, 167-179, 187-191 |
| `warden view` and the live stream | `troubleshooting-view.md` | 152-156 |

## Code lookup

`warden ui` exit codes:

| Exit | Error codes |
|---|---|
| 0 | ok |
| 1 | `failed` `usage` `target_not_found` `no_alert` `no_recording` `recording_active` `target_exists` `empty_recording` `verify_failed` `verify_unavailable` `helper_missing` `use_failed` `wait_target_absent` `wait_target_hidden` `wait_target_present` `wait_text_absent` `wait_not_stable` `session_active` `session_not_found` `app_not_found` `unsupported` `not_profileable` (perf codes) `credits_exhausted` `machine_required_for_trial` (`--claim` on a Warden Mac, rows 176-177) |
| 2 | `device_foreign` `device_busy` `device_not_leased` `no_device_leased` `ambiguous_device` `lease_not_found` `device_unknown` `device_unauthorized` `device_offline` |
| 3 | `engine_unavailable` `devtools_unavailable` `tool_missing` |
| 4 | `stale_ref` (snapshot again) |
| 5-11 | a failed `--claim`: the claim codes below |
| 130 | `interrupted` |

Claim exit codes (`claim`, `run`, `batch`, `e2e`, `ui --claim`; `--json` prints `{ok:false, command, error:{code, message, hint}}`):

| Exit | Code | Meaning |
|---|---|---|
| 5 | `NO_DEVICE` | every matching device leased at `--max` (#88) |
| 6 | `QUEUE_TIMEOUT` | `--wait` ran out behind other claims in the boot queue (#89) |
| 7 | `NO_CAPACITY` | no room to boot; `error.capacityReason` `ram-budget` `cpu-budget` `memory-pressure` `host-load` (#90), or `no-runner` (`claim --host auto`: no organization runner can take the device, #174; a Warden Mac that did not start in time or is stopping: hosts.md "Warden Macs") |
| 8 | `REQUESTER_LIMIT` | owner at `WARDEN_MAX_PER_OWNER` separate claims (#94) |
| 9 | `RUNTIME_MISSING` | no runtime / AVD for the profile (#91) |
| 10 | `HEALTH_FAILED` | devices kept failing the post-boot probe (#92) |
| 11 | `LEASE_LOST` | a held lease was released by another process (#93), or its device died and could not be recovered (#99) |
| 2 | `device_locked` `ambiguous_device` `device_offline` | unchanged |

Other codes:

| Code | Meaning |
|---|---|
| `E2eError` codes | `LOCATOR_NOT_FOUND` `LOCATOR_AMBIGUOUS` `INVALID_LOCATOR` `ACTION_FAILED` `TIMEOUT` `NOT_ACTIONABLE` `INVALID_ARGUMENT` `SESSION` `DRIVER` `ASSERTION` `PERF_BUDGET` (a `device.perf.stop()` budget breach; `warden e2e --perf` lists it under the test) `RUN_FAILED` (`run()` command exited non-zero or could not start; message has the exit code and stderr tail; `check: false` to inspect instead) `READ_DEGRADED` (a degraded read could not confirm the locator either way; row 118) `SKIPPED` (a `describe.serial` test not run because an earlier test in the group failed: fix that one; or `skipped: <reason>` for a test skipped when collected: `test.skip`, `skipIf`, `platforms`, `requires`) |
| `no driver factory configured` | `bun test` run without `--preload @delacour/warden-e2e/preload` (and no preload in `bunfig.toml`) |
| `warden e2e` exit | 0 ok, 1 a required spec failed, 2 an iPhone's runner would not start (`device_locked`; no spec ran, `e2e-report.json` has `error`), 130 interrupted |
| `warden affected --strict` | exit 3 when a changed file reaches no spec |
| `warden check` | exit 2 when another owner holds the device |
| batch job | exit 124 = job killed for exceeding its timeout |

`native.log` full of `<compose failure [shared UUID]>` (iOS 27 runtime, CI): the sim's shared cache could not be read back. The trace notes `native log: N of M messages unresolved`; the console tail skips those lines. Read the readable lines, `.ips` reports, then `xcrun simctl spawn <udid> log show --last 5m` on a leased sim.

On a spec failure read `screen-at-failure.txt` and `failure.png` in the test's evidence folder (see `specs.md`).
