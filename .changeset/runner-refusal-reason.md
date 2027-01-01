---
"@delacour/warden": patch
---

- A command refused by a Tailscale only runner says why, such as `the runner: Self-hosted runners need a Pro or Team plan. …` with the billing link, instead of always `the runner cannot take this connection now, try again shortly`. The runner's own warden passes the reason on, so update warden there.
