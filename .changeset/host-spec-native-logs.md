---
"@delacour/warden": minor
---

- A spec that fails on a warden host's device (`warden e2e --host`) leaves `native.log` and iOS crash reports beside `screen-at-failure.txt`, as a local one does. The host reads them from its own leased device and sends at most 4 MB of text per failure; past that it is cut, with a line saying so.
- A host with an older warden leaves a one-line `native.log` saying it is too old to send it. The spec result is the same.
- Large replies from a relayed runner (a screenshot, a log) are sent in frames within the relay's size limit.
- A `native.log` cut at its size limit now starts with a line saying how much was cut.
- The host reads nothing from before your lease began, so a reused device does not show its previous holder's logs or crash reports.
