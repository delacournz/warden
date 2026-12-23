---
"@delacour/warden": minor
---

- On a warden host, a lease owner is now the full identity behind the caller: machine id and user from the grant, plus the org for a relayed caller. Two callers that share a machine id but not a user or org are different owners and cannot release, heartbeat or profile each other's leases. Existing host leases are re-keyed on upgrade and keep working for the owner that took them.
- `ls --json` run through `warden host` marks each lease `mine`, and shows another owner's lease with `owner: {kind: "other", id}` (a short stable hash) and no pid.
- Through `warden host`, messages and JSON that name another owner (a device or port leased by someone else, a build lock held by someone else, `queue`, `port ls`, `doctor --leases`, the holder of a React profile in `perf react`, the device holder in a `perf start` `session_active`) show them as `other <hash>`, the same hash `ls --json` uses, and `queue` and `doctor --leases` leave out the pid of another owner's queue row. Run on the host itself, they keep showing the full owner.
- A perf session stores only the hash of whoever held the device, in `session.json` and in the collector's log, so `warden host fetch <name> perf <id>` never brings back another owner's name. `perf start`'s `session_active` on the host shows the full holder while that owner still has a lease, else `other <hash>`.
