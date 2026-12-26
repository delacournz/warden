---
"@delacour/warden": minor
---

- `warden ui screen screenshot` and `warden ui home` work on a warden host's device. The screenshot is saved on your machine.
- `warden ui logs` on a host's device reads the device's own log: the app you opened, else the whole device, the last 5 minutes by default. It takes `--since`, `--level error`, `--grep`, `--limit` and a line count.
- A host with an older warden answers `unsupported`, naming the host to update.
- `warden ui logs` on a host's device reads nothing from before your lease, whatever `--since` asks.
