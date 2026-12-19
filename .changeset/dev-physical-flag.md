---
"@delacour/warden": minor
---

- `warden dev --physical` runs the dev client on a connected phone instead of a simulator or emulator: it claims a ready phone (a picker when several are connected, else `ambiguous_device`), and `--physical --udid <id>` claims that phone.
- On an iPhone, `warden dev` installs the signed `dev` device build and relaunches the dev client through `devicectl`, pointed at Metro on the Mac's LAN address. `REACT_NATIVE_PACKAGER_HOSTNAME` overrides that address. `--variant` is refused on a phone.
- `warden dev --udid <phone>` now installs the device build and opens the dev client on the phone. It no longer tries a simulator build or `simctl`.
- A phone is never booted, restarted or shut down by `warden dev`, and its session no longer marks it persistent.
