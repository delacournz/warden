---
"@delacour/warden": minor
---

- `warden view` plays a leased device live in the desktop viewer over WebRTC (≈58 fps on a simulator or emulator), for a device on this Mac as well as a host's device (`warden claim --host`): click to tap, drag to swipe, type, plus home, shake, rotate, location and open URL. The HUD shows fps, round trip, bitrate and the path (`P2P lan`, `P2P tailnet`, `P2P srflx`, `TURN`).
- `warden view` falls back to the screenshot page in the browser when there is no viewer for this OS or no direct path within 5 s, and says why; `--browser` opens the page straight away.
- `warden view --ice auto|lan` picks how the stream looks for a path (`auto`: LAN, tailnet and Cloudflare's public STUN; `lan`: no external call). Your own TURN servers come from `WARDEN_STREAM_ICE_SERVERS` or `warden view --ice-servers` and are handed to the stream over stdin, never on the command line or in logs.
- `warden view --json` prints `mode` (`stream` or `browser`), connect `phases` for a live view and the fallback `reason` for the page.
- The stream reports its network again when the viewer's peer hides its own addresses, so the path reads `P2P lan` instead of `P2P`.
- Input the device cannot take over the live stream (clearing a field first, keys other than Enter and Backspace) is refused with a notice in the viewer instead of being dropped silently.
- `warden view <leaseId>` plays any device lease on this Mac live, including another terminal's. A view heartbeats only your own lease, so another terminal's lease still ends on its owner's terms.
