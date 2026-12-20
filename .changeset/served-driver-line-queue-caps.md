---
"@delacour/warden": patch
---

- A served driver (on a host lease) drops a request line over 8 MiB together with the client that sent it, and answers `E_BAD_REQUEST` (busy, retryable) when more than 64 requests are already waiting, instead of buffering without limit.
