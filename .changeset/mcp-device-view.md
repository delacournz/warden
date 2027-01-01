---
"@delacour/warden": minor
---

- `warden mcp` has a new tool, `device_view`: apps that render MCP Apps views show the agent's leased simulator or emulator live inside the chat, where you can tap, scroll, type, press Home, rotate and show it larger. Claude's desktop app opens it in the side panel, beside the chat.
- A view shows only a device the calling agent session leases. In an app that names no session, that is a device claimed through the same server's `ui_*` tools. The view works when the app sends its calls to a second warden server, as Claude's desktop app does.
- One view per device is live at a time: an older one offers "Show here". A view picks up again after the chat is reloaded, and says so when the device is released.
- An app that cannot decode video gets still pictures, labelled as such.
