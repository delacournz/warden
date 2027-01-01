---
"@delacour/warden": minor
---

- A self-hosted runner reports the simulators and emulators running on it (`devices`), so the web app can list them: model, OS version, state, and what kind of session holds each one and since when. A device a member holds carries their warden user id, which only owners and admins are shown. It sends no device names or ids, user names or labels, and a model only when it is a standard one such as `iphone-17` or `pixel-9`.
