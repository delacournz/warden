---
"@delacour/warden": minor
---

- New `warden org create` opens the browser to create your organization, waits for it and uses it. You sign in there first if you need to; not logged in, it runs `warden login`. `--no-browser` prints the page. Without a terminal it prints the page and exits 1; run it again once the organization exists.
- `warden login` with no organization yet offers to create one in the browser. Declining keeps you logged in.
