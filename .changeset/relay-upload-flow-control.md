---
"@delacour/warden": patch
---

- A large app pushed to a runner behind the relay is meant to wait instead of being ended as too slow when this machine uploads faster than the runner receives: the CLI now waits when the relay asks, on the uploading machine and on the runner (for command output). This needs a relay that asks; with one that does not, only the CLI's smaller send backlog changes.
