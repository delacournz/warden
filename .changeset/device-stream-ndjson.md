---
"@delacour/warden": minor
---

- New `warden stream <leaseId>` streams your leased simulator or emulator to another program: H.264 access units as JSON lines on stdout, touches, text and buttons as JSON lines on stdin. No window and no WebRTC, so an editor or desktop app can draw the device in its own view.
- `--watch` refuses input; `--fps`, `--max-edge` and `--max-bitrate` limit the picture.
- It opens only leases of the session that runs it, on this machine. The newest stream of a lease wins, and a stream ends within 2 seconds of its lease.
