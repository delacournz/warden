# warden-embed

Browser-safe half of `warden stream`: the wire protocol (`protocol.ts`), a WebCodecs player, and pointer / key helpers any host view can bundle.

- No Node, Bun, Tauri or React import outside tests: `browser-safe.test.ts` bundles every module for the browser.
- `protocol.ts` is the contract of `warden stream` (`apps/cli/src/commands/stream.ts`): a changed line shape bumps `STREAM_PROTOCOL_VERSION`.
- Points in frames are device points (`hello.width` x `hello.height`), never the encoded picture's pixels.
