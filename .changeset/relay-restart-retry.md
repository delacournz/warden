---
"@delacour/warden": patch
---

- A command on an organization runner that meets a restarting relay is now dialled once more, as documented: warden took the relay's `error` frame as final and never saw the 1012 close behind it. The retry waits 3 s (was 1 s) so the runner has reconnected first. Still never retried once output arrived or stdin was sent. In those cases, and when the runner has not reconnected by the retry, the message now says the relay is restarting.
