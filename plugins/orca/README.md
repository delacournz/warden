# Warden devices for Orca

A sidebar panel for [Orca](https://github.com/stablyai/orca) that lists the simulators and emulators the current workspace's agents lease with warden. **Open** shows one in Orca's own emulator tab; when its lease ends, the plugin detaches it.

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
- **Time left.** The panel never extends a lease. A lease held by a running command has no countdown.
- **Open.** Orca adds an emulator tab to the workspace and leaves the tab you are on in front. A workspace has one active device, so opening another replaces it.
- **Ended.** Within a few seconds of a release or expiry the device leaves the tab and is listed as ended for 10 minutes. The plugin never shuts a device down. If warden stops answering, or the plugin is disabled, reloaded or restarted, open devices are detached too.

## Limits

- **View only while Xcode's Device Hub is open.** Device Hub (Xcode 27) takes over input for every booted simulator, so taps in Orca's tab do nothing. The panel says so; quit Device Hub and press **Check again**. Quitting it can shut simulators down.
- After a lease ends Orca keeps the empty emulator tab. Opening that tab later lets Orca attach a device by its own settings (by default the last one used), leased or not. Close it when you are done.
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
