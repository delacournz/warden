# Orca plugin

`src/worker` runs in Orca's plugin process and calls the `warden` and `orca` CLIs; `src/panel` runs in a sandboxed frame with no network. They share only `src/protocol.ts` and `src/live-protocol.ts`.

- Match strictly: an owner with a session id matches by that id alone, never by folder. Another session's device must not show up.
- Towards warden: claim only for a click on Start; heartbeat and release only leases in `started` or `starting` of the saved state. warden checks neither, so an id from anywhere else ends another agent's device.
- A claim runs in a process of its own (`claim-runner.ts`). Never kill one that holds a lease: a half-booted emulator is left running and warden will not shut it down. Let it land, then release it.
- Towards Orca: `emulator attach`, `kill`, `list` only; never `shutdown`. `--focus` only for a click on Open or Show, or a finished start whose workspace is still focused; never from a timer, check or restart.
- Live view (`live/` on both sides): touch, turning and the player come from `packages/embed`; fix them there. It starts `warden stream` only for a click, or once for a finished start, with the owner's session id or, for a folder's lease, `--force`, from a match read right before.
- A finished start goes live only when a page on screen takes it (`live.take`); otherwise the tab gets it, or a device started from a hidden panel would show nowhere.
- A live view lives as long as its page keeps asking (`live.hold`), so a hidden, closed or crashed page leaves no stream. Never restart one without a click: two views would take the device from each other forever.
- Orca drops messages over its limits (per plugin: 120 requests and 200 posts in 10 s, 64 KiB and 256 KiB each). Frames are bundled for that; count before adding a message.
- Save an open device before attaching it, or a worker that dies mid-attach leaves a device nobody detaches.
- Orca ends a worker on any unhandled rejection: catch every promise you do not return.
- Names and labels come from other programs: `textContent`, never markup.
- `dist/plugin` may be loaded in a running Orca, which reloads on change; tests build to `dist/test`.
