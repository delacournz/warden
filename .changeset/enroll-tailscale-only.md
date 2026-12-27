---
"@delacour/warden": minor
---

- `warden host enroll` with a code made for a Tailscale only runner says whether members can reach the Mac over your tailnet. Without Tailscale the Mac is still enrolled, with a warning that nobody can use it until you connect Tailscale. `--json` gains `network` and `tailscale`.
- `--host auto`, and `warden claim ios` off macOS, skip a Tailscale only runner that has reported no Tailscale address and say why. Setting up a Mac as a runner from `warden claim ios` waits until the runner can be reached.
- The hosts guide covers enrolling a runner as Tailscale only from the start, and making that the default for new runners.
- A command on a Tailscale only runner that reported no Tailscale address now also says to update `warden` on that Mac, not only to check Tailscale.
