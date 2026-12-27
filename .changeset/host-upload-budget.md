---
"@delacour/warden": patch
---

- A host keeps at most 16 GiB of one caller's uploaded builds and 64 GiB in all. When a new upload needs room, the least recently used ones are removed first, never one used in the last hour; with no room to make, the upload is refused with `… uploads … are at their limit`. Every copy of a build counts, whatever name it was sent under, and an upload in progress holds room for a full-size build (4 GiB) until it ends. An upload that finds the rest of a budget held by uploads in progress waits for one to end, up to 5 minutes, before it is refused.
