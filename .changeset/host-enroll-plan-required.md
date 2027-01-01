---
"@delacour/warden": patch
---

- `warden host enroll` says when a code needs a paid plan because its runner uses warden's relay, links to the billing page, and says the same code still works after upgrading (before: it told you to ask for a new code). A Tailscale only runner needs no paid plan.
