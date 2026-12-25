---
"@delacour/warden": patch
---

- A build whose file name has accents, apostrophes, brackets or other non-ASCII characters (`Café.app`, `Bob's App.app`, `App (Dev).app`) installs on a host's device. It was refused before upload. The host stores it under a safe name; the app itself is unchanged, and older hosts take it too.
