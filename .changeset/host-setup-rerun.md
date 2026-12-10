---
"@delacour/warden": patch
---

- Running `warden host setup <name>` again on a host that is already set up (to upgrade it) works without flags. Setup now keeps the key that opened its shell and logs in with it next time, instead of warden's own key, which only reaches the forced command. A host set up by an older warden falls back to ssh's default keys.
- When the setup shell lands in warden's forced command anyway, `warden host setup` says so and tells you to pass `--setup-identity`, instead of failing with `uname failed: … refused`.
- The npm `warden` command warns on stderr when `@delacour/warden` and its platform package (`@delacour/warden-<os>-<arch>`) are different versions, such as after an upgrade whose platform tarball was not available yet. The warning says which version runs and how to reinstall a matching pair.
