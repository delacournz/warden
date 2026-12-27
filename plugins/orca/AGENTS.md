# Orca plugin

`src/worker` runs in Orca's plugin process and calls the `warden` and `orca` CLIs; `src/panel` runs in a sandboxed frame with no network. They share only `src/protocol.ts`.

- Match strictly: an owner with a session id matches by that id alone, never by folder. Another session's device must not show up.
- Read-only towards warden: no claim, heartbeat or release. Towards Orca: `emulator attach`, `kill`, `list` only; never `--focus` or `shutdown`.
- Save an open device before attaching it, or a worker that dies mid-attach leaves a device nobody detaches.
- Orca ends a worker on any unhandled rejection: catch every promise you do not return.
- Names and labels come from other programs: `textContent`, never markup.
- `dist/plugin` may be loaded in a running Orca, which reloads on change; tests build to `dist/test`.
