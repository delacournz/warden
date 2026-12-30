---
"@delacour/warden": minor
---

- `warden host bootstrap` turns a Mac that a server started into a serving runner, with nobody at it: the one-time code comes on stdin and the API from `WARDEN_API_URL`. It checks the credential with the relay, starts the uplink service and prints one JSON document. Each failure has its own `status` and exit code (30-34), and it is safe to run again.
- The uplink service that `warden host enroll`, `host service start` and `host bootstrap` install keeps `WARDEN_EPHEMERAL` when it is set, so `WARDEN_EPHEMERAL=0` makes a runner keep its simulators after they shut down.
