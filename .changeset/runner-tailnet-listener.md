---
"@delacour/warden": minor
---

- A self-hosted runner set to Tailscale only takes laptops on its own tailnet address (port 47600, or `WARDEN_DIRECT_PORT`) instead of through the relay. The relay still decides who may connect, before anything runs; commands and live video stay on the tailnet.
- `warden host doctor` on a runner shows whether Tailscale is up. On a Tailscale only runner it fails when laptops cannot reach it, and says why.
