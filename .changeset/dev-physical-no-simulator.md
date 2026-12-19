---
"@delacour/warden": patch
---

- `warden dev` on a physical iPhone (`--udid <phone-udid>`) no longer launches Simulator.app: the "show simulator" step is skipped for a phone, and the dashboard's show action (`d`) reports n/a.
