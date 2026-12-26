---
"@delacour/warden": minor
---

- On Linux and WSL2, `warden claim ios` claims on your organization's least busy online runner with no `--host`: signed in, it is the only command you need. `--view` works with it too. Macs, Android claims and claims with `--host`, `--remote` or a named phone are unchanged.
- Not signed in, a terminal offers to sign you in and then finishes the claim; otherwise it exits 15 (`HOST_UNKNOWN`) and the hint says how.
- With no runner set up, a terminal offers any Mac you already added over ssh, to set up a Mac (it opens the page, prints the steps, waits for the runner and then claims on it) or to rent a hosted simulator, with the price shown. A hosted simulator is never started unless you pick it. With `--json` or no terminal it exits 7 (`NO_CAPACITY`, `no-runner`) with the link in the hint.
