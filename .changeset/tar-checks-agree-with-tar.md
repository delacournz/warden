---
"@delacour/warden": patch
---

- A host refuses an uploaded build, and `warden host fetch` a perf session, whose tar holds a file named with a trailing slash or a header magic that is neither ustar nor GNU tar.
- The helper and viewer downloads are refused when their tarball holds a directory or link that carries data, a file named with a trailing slash, a pax global header that sets anything but a comment, or an entry below a link spelled in another case.
