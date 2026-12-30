---
"@delacour/warden": patch
---

- An organization without a paid plan can add up to 3 of its own runners, Tailscale only: connect Tailscale on the machine and on each laptop. `warden host enroll` says so when a code needs a paid plan because its runner uses warden's relay. When the organization is at its runner limit, or the runner's name is taken, it says the same code still works once that is fixed (before: it told you to ask for a new code). `--host auto` skips a runner past that limit. The hosts guide covers it.
