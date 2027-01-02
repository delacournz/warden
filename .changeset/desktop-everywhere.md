---
"@delacour/warden": minor
---

- `warden desktop` works under WSL2 on x64: it opens the Windows app's dashboard, which runs the warden in the distro you started it from.
- `warden desktop` and `warden view` work on Linux x64, with live video and input (needs WebKitGTK 4.1). Screen recording is not available there yet.
- On Linux the app plays video with the system's own H.264 decoder. When there is none, the device window offers to install your distribution's, or shows the command to run.
- On Linux, `warden view` and `warden desktop` say when there is no display, or which library to install.
- On a Linux or Windows PC the dashboard opens the screenshot page for an Android emulator running on that PC; devices on a Mac or in the cloud play live.
- New iOS / Android session in the dashboard asks where to run the device: this machine, a self-hosted runner, any free runner, a Warden Mac (iOS) or a hosted emulator (Android). Choices that cost money say so, with the price when you are signed in, and the dashboard shows progress while the device starts.
- The dashboard lists hosted devices (`warden claim --remote`) too.
- `warden host ls --json` runners say `managed` (a Warden Mac) and `unusable` (why a claim of `ios` / `android` cannot go there now).
- `warden desktop --install` off macOS is refused.
