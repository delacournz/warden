---
"@delacour/warden": patch
---

- `warden login`, `warden billing --top-up` and the `warden view` page open a link in the browser only when it is `https:`, or `http:` to this machine (`localhost`, `127.0.0.1`, `[::1]`). Any other link is printed for you to open, as with `--no-browser`.
