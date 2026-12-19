---
"@delacour/warden": minor
---

- `warden app ensure --lease <host lease>` and `warden dev --host` build Android for the host's CPU, not the laptop's: an x64 Linux or WSL laptop now builds `arm64-v8a` for an Apple-silicon host's emulator instead of an APK that installs and then crashes at launch.
- New `WARDEN_ANDROID_ABI=arm64-v8a|x86_64` env var picks the ABI of warden's own Android builds; any other value fails the build before Gradle runs. A build for another ABI than this machine's is cached apart, so existing cached builds keep hitting.
- arm64 Linux (`aarch64`) now builds `arm64-v8a` instead of `x86_64`.
- An Android install on an emulator (here or on a host) is refused with `abi_mismatch` when the APK has no native code for the emulator's ABI, naming the `WARDEN_ANDROID_ABI` value to rebuild with.
- `warden version --json` reports `arch` (the machine's CPU).
