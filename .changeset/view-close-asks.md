---
"@delacour/warden": minor
---

- Closing a `warden view` window asks the same question for every device: local, on a runner or hosted. **Keep running** leaves the device and its lease; **Shut down device** stops it and releases the lease. Before, only a hosted device asked: a runner's device was shut down without asking and a local one was left running.
- **Shut down device** also deletes a simulator warden created, as `warden release --shutdown` does. The window warns about its apps and logins first, and the terminal says it was deleted.
- When warden won't shut a device down (it was already running when leased, or it is a physical device), the window says why before you choose and offers **Release device** instead.
- `--keep`, `--release` and `--no-shutdown` now only set what happens when nobody is asked: Ctrl-C and the screenshot page. The answer in the window wins over them.
- While the close prompt is open, keys go to the prompt and not to the device, so Enter picks the focused button.
