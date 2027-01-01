---
"@delacour/warden": minor
---

- `warden dev --host` works on a runner reached through the relay or over Tailscale, not only over ssh. Metro stays on your machine, and a saved file refreshes the app on the runner's device. Nothing is opened to the internet.
- `warden dev ios --host cloud` and `--host auto` pick or start the Mac for you, and `--host <name>` finds your organization's runners.
- A runner whose warden is too old to do this is refused before a device is claimed, with how to update it.
- `warden run`, `batch` and `e2e` refuse `--port` and the dev client on every host with the same message.
