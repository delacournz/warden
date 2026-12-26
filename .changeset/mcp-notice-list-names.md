---
"@delacour/warden": patch
---

- The `warden mcp` truncation notice (`[warden: output truncated. …]`) names a shortened list by its key only when the key is a short identifier (letters, digits and `_`, up to 40 characters). A list under any other key reads `a list: the last N of M kept`, so text an app puts in an object key never appears in the notice.
