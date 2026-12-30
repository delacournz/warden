---
"@delacour/warden": minor
---

- `warden claim ios --host auto` claims on a Warden Mac, a hosted Mac warden starts for your organization, when none of its own runners can take the claim. `--host cloud` always does. `run`, `batch` and `e2e` take both. The claim shows the start step by step, waits up to `--wait` (default 10 minutes) and says once per start that the Mac is billed per minute. `--no-wait` claims only on a Mac that is already online and never starts one.
- On Linux and WSL2 a plain `warden claim ios`, and now `warden ui open --claim` too, do the same with no flag. A plain `warden claim ios` on a Mac stays on that Mac.
- **Behaviour change: `warden claim ios --remote --json` can answer another shape.** `--remote` is now `--host auto` for iOS: on your organization's online runner or a Warden Mac it answers a host lease with `udids` and no `remoteIds` (`leases[].host` and `udid`, no `remoteId`). A script that reads `remoteIds` must handle both. This applies as soon as you update if your organization has an online runner. Such a lease can be driven with `warden ui` and `warden e2e`. Where Warden Macs are not available and no runner is free, or the Mac it got is stopping and there is no other, or the runner list cannot be read, it leases a hosted simulator as before, with the same JSON (`remoteIds`), and says so on stderr. `--host cloud` does not fall back. `android --remote` is unchanged.
- A claim that meets a Mac about to stop gets another one. With `--host <name>` it exits 7 and suggests `--host auto`; a repeated `--idempotency-key` whose lease is on that Mac is told to release the lease first.
- Asking for a Warden Mac sends the hashed machine id, so a first claim from your own machine unlocks the free trial as it does for a hosted device. Where it cannot, the claim ends with `machine_required_for_trial`.
- With no credit the claim ends with `The organization has no credit` and the top-up link (`--json`: `credits_exhausted`, `billingUrl`).
- `cloud` is a reserved host name: `warden host add cloud` is refused. If you already have a host called `cloud`, add it again under another name to keep using it.
