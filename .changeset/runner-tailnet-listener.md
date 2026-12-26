---
"@delacour/warden": minor
---

- A self-hosted runner set to Tailscale only takes laptops on its own tailnet address (port 47600, or `WARDEN_DIRECT_PORT`) instead of through the relay. The relay still decides who may connect, before anything runs; commands and live video stay on the tailnet.
- Laptops reach a Tailscale only runner straight over the tailnet, with a short-lived ticket instead of your login session, and never fall back to the relay. `--host` follows the setting by itself when it is switched on or off.
- `warden view` on a Tailscale only runner streams over the tailnet only: no STUN, no TURN, and `--ice turn` is refused.
- `warden host ls` shows `tailscale` for such a runner (`relayed: false` with `--json`), and `warden host doctor <name>` says whether the path is direct or through a Tailscale DERP relay.
- `warden host doctor` on a runner shows whether Tailscale is up. On a Tailscale only runner it fails when laptops cannot reach it, and says why.
- The hosts guide explains how to set up a Tailscale only runner, with a sample access rule: TCP 47600 for commands, UDP 49152-65535 for live video.
- A command on a Tailscale only runner ends with an error when the runner stops answering for about two minutes, for example because the Mac went to sleep.
