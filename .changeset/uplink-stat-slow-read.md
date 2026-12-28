---
"@delacour/warden": patch
---

- A runner stays online while its capacity figures are slow to read. On a cold Mac, the first claim's golden build made `warden host uplink` miss its status reports for over a minute, so the relay took the runner offline and the claim failed with `the runner is offline`. The uplink now repeats its last figures (up to 5 min old) when a read takes over 5 s.
