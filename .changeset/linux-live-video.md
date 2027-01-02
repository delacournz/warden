---
"@delacour/warden": minor
---

- `warden view` of a device on a Linux host says live video is not available there yet and shows screenshots. A `warden-stream` built for `linux-x64` is used as soon as it is beside `warden`, in `$WARDEN_HOME/simd/<version>/`, or named by `WARDEN_STREAM_PATH`.
- `warden view` falls back to screenshots when a stream connects but sends no video within 5 seconds.
- `warden doctor` shows what live video captures with, and on Linux whether the stream publisher is there.
- `warden doctor` checks `/dev/kvm` on Linux and names the fix, and `warden host doctor <name>` warns when a Linux host cannot use it.
