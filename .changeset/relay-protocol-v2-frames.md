---
"@delacour/warden": patch
---

- The relay protocol gains version 2 control frames (`hello`, `stat` and `policy`), decoded strictly, and a channel's owner can carry an organization; relays that speak version 1 keep working. Nothing sends the new frames yet.
