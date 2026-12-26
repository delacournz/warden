---
"@delacour/warden": patch
---

- A host keeps at most 16 GiB of one caller's uploaded builds and 64 GiB in all. When a new upload needs room, the least recently used ones are removed first, never one used in the last hour; with no room to make, the upload is refused with `… uploads … are at their limit`.
