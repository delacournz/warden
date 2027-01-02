# Orca plugin

`src/worker` runs in Orca's plugin process and calls the `warden` and `orca` CLIs; `src/panel` runs in a sandboxed frame with no network. They share only `src/protocol.ts`.

- Match strictly: an owner with a session id matches by that id alone, never by folder. Another session's device must not show up.
- Towards warden: claim only for a click on Start; heartbeat and release only leases in `started` or `starting` of the saved state. warden checks neither, so an id from anywhere else ends another agent's device.
- A claim runs in a process of its own (`claim-runner.ts`). Never kill one that holds a lease: a half-booted emulator is left running and warden will not shut it down. Let it land, then release it.
- Towards Orca: `emulator attach`, `kill`, `list` only; never `shutdown`. `--focus` only for a click on Open or Show, or a finished start whose workspace is still focused; never from a timer, check or restart.
- Save an open device before attaching it, or a worker that dies mid-attach leaves a device nobody detaches.
- Orca ends a worker on any unhandled rejection: catch every promise you do not return.
- Names and labels come from other programs: `textContent`, never markup.
- `dist/plugin` may be loaded in a running Orca, which reloads on change; tests build to `dist/test`.
