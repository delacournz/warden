---
"@delacour/warden": minor
---

- New `warden host logs [--since <duration>] [--follow] [--json]`, run on a host: the commands other machines ran there (who, what, and any refused, with the reason), the uplink's status lines and the lease events, merged by time. `--follow` tails it live.
- A host keeps those commands in `$WARDEN_HOME/logs/host-activity.jsonl`: readable by its user only, 10 MB at most, secret flag values hidden, heartbeats left out. A laptop cannot read it over `warden host run`.
- `warden events` prints the local date for entries older than a day, to match the local time beside it; it was the UTC date.
