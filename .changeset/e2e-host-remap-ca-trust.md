---
"@delacour/warden": minor
---

- `warden e2e` trusts the warden CA on each leased simulator or emulator before the specs when a suite's `hosts` has a TLS-terminated entry. iOS: `simctl keychain add-root-cert`. Android: the cert goes into the user CA directory under `adb root` (a `google_apis` image; Play images cannot be rooted). A failed install only warns.
- New suite option `installCa: false` skips the install for apps that bundle the CA or do not need it.
- Releasing a lease removes the Android user CA. The iOS simulator keeps it, since `simctl keychain` can only add a root or reset the whole keychain.
- New `trust` condition area, shown in `warden ui status`.
