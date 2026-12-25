---
"@delacour/warden": minor
---

- `warden e2e --host <name|auto>` runs a suite on another Mac's devices: it claims them there, sends and installs the build, runs the specs on your machine against the host's drivers and releases them. Simulator and release builds only; the dev client, perf, camera and a suite `setup` are refused there.
- In a spec on a host's device, `device.perf` and `device.camera.set` fail with a clear error instead of acting on your machine.
