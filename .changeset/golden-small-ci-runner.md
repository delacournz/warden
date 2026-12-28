---
"@delacour/warden": patch
---

- A golden build waits up to 5 minutes for its simulator to shut down. On a busy hosted runner it gave up after 60 s and threw the finished golden away.
- On CI with 3 cores or fewer, a golden build waits at most 90 s for the simulator to settle instead of 300 s. A runner that small does not settle either way, so a cold golden is about 3 minutes quicker there.
