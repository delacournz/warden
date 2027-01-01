# warden-embed

Browser-safe half of `warden stream`: the wire protocol (`protocol.ts`), a WebCodecs player, and pointer / key helpers any host view can bundle.

- No Node, Bun, Tauri or React import outside tests: `browser-safe.test.ts` bundles every module for the browser.
- `protocol.ts` is the contract of `warden stream` (`apps/cli/src/commands/stream.ts`): a changed line shape bumps `STREAM_PROTOCOL_VERSION`.
- `view/` is the page `warden mcp` serves for `device_view`, bundled into one HTML file by `apps/cli/src/mcp/device-view/page.ts`. It has no origin, no network and no storage: everything goes through tool calls (`device-view.ts` is that contract). `view/main.ts` alone touches the DOM and `@modelcontextprotocol/ext-apps`; behaviour belongs in the modules beside it, which have tests.
- Points in frames are device points (`hello.width` x `hello.height`), never the encoded picture's pixels.
