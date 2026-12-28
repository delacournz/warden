---
"@delacour/warden": minor
---

- Capacity limits are turned off for now, for every claim: local, over ssh and on an organization runner. The RAM/CPU budget and memory pressure no longer hold or queue a claim, and `WARDEN_CAPACITY=on` is ignored. `warden capacity` and `warden queue` still print the numbers and say limits are not enforced (`enforced: false`).
- A runner's own limits still apply to members' claims: device cap, RAM and CPU ceilings, exclusive use. Set a device cap on a runner that must not be overbooked.
- `claim --host auto` skips a runner that reports no room only when that runner enforces its budget.
- A member's claim on a runner with limits set now starts a background `gc` that shuts down idle devices and boots none. Before, it started none, so released devices could stay booted.
- `warden gc --no-boot` starts no device: it skips warm-pool boots and pending Android snapshot builds.
- The `--max`, `--wait`, `--priority` and `warden queue` help says what applies while capacity limits are off.
