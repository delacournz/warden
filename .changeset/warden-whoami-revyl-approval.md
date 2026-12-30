---
"@delacour/warden": minor
---

- `warden whoami` shows the approval code and link while an organization's hosted-device workspace waits for approval, and `--json` reports it as `remote.approval: { userCode, uri, expiresAt }`.
- `warden whoami --json` reports `remote.dashboard` when you can open the organization's hosted device dashboard from warden's web dashboard.
