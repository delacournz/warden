---
"@delacour/warden": patch
---

- The warden skill's hosts reference points to a new example workflow, `remote-runner.yml`: a GitHub-hosted Mac enrolls as an organization runner from a one-time code kept in an Actions secret, stays up for a set time, and prints no host id, organization id or relay address in its log.
