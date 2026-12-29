# Warden devices for Orca

A sidebar panel for [Orca](https://github.com/stablyai/orca) that lists the simulators and emulators the current workspace leases with warden, and starts new ones. **Open** brings one up in Orca's own Mobile Emulator tab; when its lease ends, the plugin detaches it. **Live view** shows it in the panel itself, and takes taps while Xcode's Device Hub is open.

## Try it

Needs Orca 1.4.274 or newer, with `warden` installed.

```bash
bun install
bun run --cwd plugins/orca build
orca plugin inspect plugins/orca/dist/plugin
orca plugin dev load plugins/orca/dist/plugin   # prints what it asks for and the command to approve it
```

Undo with `orca plugin dev unload plugins/orca/dist/plugin`. The plugin runs with your user's access: it starts `warden`, `orca` and `xcrun`.

## What it shows

- **Whose devices.** A lease belongs to a workspace when its session id is one of the agents Orca reports there. A lease without a session id (claimed from a plain shell) belongs to the workspace whose folder it was claimed in. Everything else is hidden.
- **Time left.** A lease held by a running command, or by the terminal it was claimed in, has no countdown. The panel extends only devices it started, while they are open in the tab or in the live view; a live view of an agent's device keeps that lease alive too.
- **Not running.** A lease outlives a simulator that was shut down or an emulator that crashed. Such a device cannot be opened.
- **Open** and **Show** bring the Mobile Emulator tab to the front. A workspace has one active device, so opening another replaces it. **Detach** takes the device out of the tab and leaves it running.
- **Someone else's device.** When the tab shows a device this workspace does not lease, the panel names it and the workspace that leases it, or says that nothing reserves it. It does not touch that device.
- **Ended.** Within a few seconds of a release or expiry the device leaves the tab and is listed as ended for 10 minutes. The plugin shuts down only devices it started. If warden stops answering, or the plugin is disabled, reloaded or restarted, open devices are detached too.

## Live view

warden's own picture of the device, in the panel: tap, drag, scroll, type, **Home** and **Rotate**. Every simulator and emulator on this Mac has it. Xcode's Device Hub (Xcode 27) takes over input for every booted simulator, so taps in Orca's tab do nothing while it is open; **Open** then shows the live view, and a device that is already in the tab offers **Switch to live view**.

- It needs a warden with `warden stream`. An older one is told apart, and Orca's tab stays the way in.
- It runs only while you look at it. Hide the panel and it stops; it never starts again by itself. The one time it opens without a click on it is for a device you just started (below).
- A device has one live view, and the newest wins. The other says so and offers **Show here**.
- It ends within 2 seconds of the lease. `warden release --shutdown` keeps the lease until the device is off, so the picture stops first.
- For an agent's lease it runs as that agent's session, and warden keeps the lease alive while it runs, as for any stream by the lease's owner. For a lease that belongs to the folder it borrows the device (`warden stream --force`), which by itself does not extend the lease; the panel extends it for a device started here.

## Start a device

**Start iPhone** and **Start Android** run `warden claim` in the workspace's folder. You can keep working and leave the panel; **Cancel** ends the start. When the device is ready it opens by itself, unless you opened another one meanwhile. Its tab comes to the front only if you are still in that workspace.

While Device Hub holds the new simulator's input it opens in the live view instead, if you are still in that workspace with this panel on screen. With the panel hidden, or a warden without `warden stream`, it goes to the tab.

- **Whose lease it is.** With exactly one agent in the workspace (one Orca reports a session id for), the lease is that agent's: it can use the device at once, and with warden's agent hooks installed it is released when that session ends. With no agent or several, the lease belongs to the folder.
- **Agents cannot use a folder's device on their own.** `warden check` tells them someone else holds it and `warden ui` refuses, also for an agent in the same folder. An agent you ask to use it needs `warden ui … --force`. To give an agent its own device, start it while that agent is the only one, or let the agent claim one.
- **How long it lasts.** 30 minutes, extended while the device is open in the tab or its live view shows. After that it runs out like any other lease; warden, not the plugin, then decides what happens to the device.
- **Stop** releases the lease and shuts the device down. Only devices started from the panel have it.
- **Cancel can take a while.** A claim that already has a device finishes its boot and is then shut down, because ending it halfway would leave an emulator running.
- **Reloading the plugin** keeps started devices and cancels starts under way.

## Limits

- **Orca's tab is view only while Xcode's Device Hub is open.** Use the live view. The panel notices within seconds when Device Hub is gone.
- An emulator that was already turned when its live view opened shows its picture sideways until you press **Rotate**; taps land right either way.
- A tap that stops a scroll still coasting on an iPhone does nothing else, as on a real one.
- After a lease ends Orca keeps the empty Mobile Emulator tab. Opening that tab later lets Orca attach a device by its own settings (by default the last one used), leased or not. Close it when you are done.
- After `orca plugin restart` the panel or the next workspace switch starts the plugin again; until then nothing is open to watch.
- Devices on another Mac, warden cloud devices and real iPhones are listed but cannot be opened: Orca's tab shows local simulators, emulators and Android devices.
- An agent whose session id Orca does not report stays hidden. For agents warden does not recognise, set `WARDEN_SESSION_ID` to the id Orca knows, or their leases count by folder.
- Leases are cooperative, not a security boundary: Orca's own device picker can still open any device.

## Settings

| Setting | Empty means |
|---|---|
| warden path | `PATH`, then your login shell, then `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, then the Warden app's CLI |
| WARDEN_HOME | warden's default lease store |
| orca path | the CLI inside Orca.app, then `PATH` |

Problems: `orca plugin logs local.warden-devices`.
