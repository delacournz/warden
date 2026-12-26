---
"@delacour/warden": patch
---

- `warden dev --host` for a bare React Native app on Android: the `port 8081 is in use on <name>` error says an earlier `dev --host` session whose connection dropped can be what holds the port, until the host's ssh drops that connection.
