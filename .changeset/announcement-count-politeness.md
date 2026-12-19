---
"@delacour/warden": minor
---

- Announcements carry `politeness` (`polite` | `assertive`): on iOS from the announcement's queue attribute (`announceForAccessibilityWithOptions(msg, { queue: true })` is polite, a plain announcement assertive), on Android from the live region's `accessibilityLiveRegion`. `device.announcements()`, `warden ui a11y announcements` and matcher failures show it.
- New `expect(device).toHaveAnnouncedTimes(text, n, { since, windowMs, kind, politeness })` and `toHaveAnnouncedOnce(text, opts)`: exactly n matching announcements after a quiet window (default 1500 ms) with no new match, so the count is final. A failure lists every announcement seen with its kind, politeness and time.
- `toHaveAnnounced` takes `kind` (`announcement` | `live-region`) and `politeness`.
- `warden ui a11y announcements --wait <text|/re/> [--times n] [--within ms] [--kind k]` waits for a match (or exactly n) and exits 1 when it does not come; `--json` has `matched`, `events` and `seen`.
- `warden ui a11y announcements --follow` prints new events until Ctrl-C; `--all` or `--kind screen-changed,layout-changed` also lists the text-less screen and layout changes, which were dropped before.
- `warden ui a11y audit` and `device.a11yAudit()` report `ran`: every engine that ran, clean or not, so a native audit that ran clean no longer looks like one that never ran.
