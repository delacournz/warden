---
"@delacour/warden": patch
---

- The warden skill's hosts reference lists the example `remote-runner.yml` workflow's new `profile` input: the runner builds that profile's golden simulator before it goes online, so the first claim on a hosted Mac does not wait for the build.
