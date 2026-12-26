---
"@delacour/warden": patch
---

- When a laptop drops off a relayed runner (killed, asleep, connection lost) while it streams or drives a device, the runner now stops the device's stream and closes its driver before the process ends. Before, a second stop signal could end it first, leaving the simulator encoding video nobody watches.
