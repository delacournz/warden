# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Mobile developers (Expo, React Native, native iOS and Android) who pair with AI coding agents. The agent drives a leased simulator or emulator, often headless or on a remote host. The developer opens `warden view` to watch what the agent is doing on the device, take over by hand, reproduce a bug, or set device conditions. Watching the agent and occasionally taking over is the main use; driving by hand all session is secondary.

## Product Purpose

The warden viewer shows and drives one leased iOS simulator or Android emulator per window, wherever it runs (this Mac or a remote host over ssh). Success: the developer sees the agent's device live with low latency, can step in without disturbing the lease, and can put the device into the state they need (appearance, text size, accessibility, permissions, location) without leaving the viewer.

## Positioning

Unlike Simulator.app or other simulator tools, the viewer works for headless and remote devices (WebRTC over LAN or a tailnet), is lease-aware, and everything it changes on the device is undone by `warden release`, so the agent's device comes back clean. The UI should make that visible: which conditions are set, and that release undoes them.

## Operating Context

- Launched by `warden view <leaseId>` from a terminal or by an agent; one window per device, all in one app (one dock icon).
- Often sits beside an editor and an agent session for long stretches, frequently pinned on top.
- Scopes: `drive` (input allowed) and `view` (watch only); a drive session also has a watch/drive toggle.
- Device conditions already exist as `warden ui` commands on the device's driver; the viewer reaches them through the stream's data channel to `warden __device-stream`.

## Capabilities and Constraints

- Tauri v2 desktop app, React 19, Tailwind v4, `@delacournz/apogee` design system, Phosphor icons. macOS (arm64, x64) and Windows; no Linux.
- Equal visual parity on macOS and Windows: one look rendered by the webview, no OS-specific materials.
- The webview never talks to a server and never sees session secrets (bar the `warden` kind's ICE servers).
- Stream is H.264 video only, quality fixed at start, no audio.
- Not available today, so not shown: mute, stream quality/codec switching, colour filter, Liquid Glass setting, show borders, app switcher, foreground app version/path.
- iOS skips camera and notification permissions; Android has no shake and skips reminders.

## Brand Commitments

warden name, lowercase. App icon comes from warden-monorepo's brand package and is never hand-edited.

## Product Principles

1. The device is the subject: chrome stays quiet and never hides the picture the developer is changing.
2. Honest controls: show only what works on this device right now; a disabled control says why.
3. Leave the device clean: changes are visible as changes, and release undoes them.
4. Watching comes first: nothing the viewer does should surprise an agent mid-run.
