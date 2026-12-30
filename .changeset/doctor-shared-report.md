---
"@delacour/warden": minor
---

- `warden doctor`, `warden doctor --leases`, `warden host doctor` and `warden perf doctor` print the same way: checks in titled groups, long details wrapped beside the name, what to do about a problem on its own `→` line, and a last line that counts the results and names what failed.
- Piped, every doctor prints one unwrapped line per check. `warden host doctor` lines now start with `✓`, `!` or `✗` instead of `ok`, `warn` or `FAIL`.
- `--json` from `warden doctor` and `warden host doctor` adds `hint`, what to do about a check, when it is known. The `simctl` detail says `xcrun simctl available` instead of a usage line, and the detail for a db newer than this warden names `warden update`.
- `warden perf doctor` runs its checks at the same time, and says once why there is no device to check.
- A doctor shows a spinner at a terminal while its checks run.
