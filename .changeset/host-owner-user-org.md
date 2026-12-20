---
"@delacour/warden": minor
---

- On a warden host, a lease owner is now the full identity behind the caller: machine id and user from the grant, plus the org for a relayed caller. Two callers that share a machine id but not a user or org are different owners and cannot release, heartbeat or profile each other's leases. Existing host leases are re-keyed on upgrade and keep working for the owner that took them.
- `ls --json` run through `warden host` marks each lease `mine`, and shows another owner's lease with `owner: {kind: "other", id}` (a short stable hash) and no pid.
