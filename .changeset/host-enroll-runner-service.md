---
"@delacour/warden": minor
---

- `warden host enroll` makes a Mac an organization runner with a one-time code from the web app: the code is read from a hidden prompt, `--token-file` or piped stdin (never an argument), the host credential is saved readable by you only and never printed, and the uplink starts as a LaunchAgent that reconnects after a restart. `--api`, `--no-service`, `--json`. The runner's name is set when an admin makes the code in the web app.
- `warden host unenroll` stops and removes the service and deletes the credential on this Mac; the runner stays listed in the web app until an organization owner or admin removes it there.
- `warden host service status|start|stop` manages the uplink LaunchAgent (`nz.co.warden.host-uplink`, logs in `$WARDEN_HOME/logs`).
- `warden host doctor` with no host name checks this runner: enrollment, the service, and warnings when the Mac sleeps, auto-login is off or Remote Login is on.
