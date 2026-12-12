---
"@delacour/warden": patch
---

- `warden view`: Save screenshot now saves the device's screen at native resolution (taken on the device's machine and sent over the stream, so it works for a host lease too), named `<device>-<YYYYMMDD-HHMMSS>.png` so a second save never overwrites the first. If that fails, the stream's frame is saved and the notice says why.
- The viewer's stats (fps, round trip, bitrate, path) move off the picture into a tooltip on the status in the title bar, so they no longer cover the device's status bar.
- The picture keeps the device's shape at any window size, including maximised, snapped or resized windows: the spare room shows the window's background instead of black bars.
- The open-URL box fits narrow windows and labels its input for assistive tech; the title bar drops the trailing `· warden`.
