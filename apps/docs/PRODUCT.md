# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Primary: **developers building iOS / Android / React Native (Expo) apps with coding agents** (Claude Code, Codex, Cursor, Copilot, Gemini CLI, OpenCode, Windsurf and others), often several agents across worktrees in parallel on one Mac. Their jobs, in the order they meet them:

1. **Let the agent see and drive the app.** The agent needs a simulator it owns, a way to read the screen and tap/type, and proof its change works, without touching the human's own Simulator.app or another agent's device.
2. **Keep what the agent verified as an e2e test.** What the agent just checked by hand becomes a `*.e2e.ts` spec that keeps passing, on the same driver and the same testIDs.
3. **Run the suite fast.** The suite fans out across many leased simulators instead of running serially on one, for humans, agents and CI alike.

Secondary: the agents themselves, which read the docs as Markdown (`.md` twins, `/llms.txt`, `/llms-full.txt`) and follow the embedded warden skill.

The site serves a public open-source audience discovering warden and is the working reference for existing users.

## Product Purpose

`warden` is an open-source AI agent toolkit (a CLI plus an e2e framework) that closes the loop for coding agents on mobile: an agent claims a simulator or emulator, drives the app with `warden ui`, saves what it verified as a spec written with `@delacour/warden-e2e`, and `warden e2e` runs the suite across N leased devices in parallel. Underneath, every device, port and app build on the Mac is leased machine-wide, so parallel agents and runs never collide.

Success: an agent proves its own UI change on a real simulator in the same session, the proof stays as a test, and the suite finishes in a fraction of the serial time on the same Mac.

## Positioning

Category: **AI agent toolkit for React Native** (and Expo, and native iOS/Android). Say "toolkit" wherever the copy names what warden is: the landing `<title>`, docs titles, meta descriptions, README, npm, the skill.

Tagline (the h1): **"Every agent gets its own simulator."** The lede under it names the verbs: drive, debug (component tree, Metro logs, network requests), profile, and keep what was checked as E2E tests. Isolation for parallel agents across worktrees (devices, ports, builds) is what makes the toolkit safe to run N at once; testing is one capability, not the headline.

Simulator locking, agent device control, remote devices (another Mac, an organization runner or a hosted device) and an e2e test framework in one CLI (the landing's "one CLI · four jobs" strip: `warden claim`, `warden ui`, `--host`, `warden e2e`), on one shared driver (no second tool for device control, no separate lease daemon), made parallel-safe by machine-level leasing. One sqlite lease registry (`~/.warden/warden.db`, `BEGIN IMMEDIATE` as the cross-process mutex) is shared by every agent session, worktree, repo, CI job and user shell on the Mac. `warden ui` and the spec runner use the same driver, so `warden ui record start` … `record stop` turns an exploration into a spec. It never touches devices it didn't create or lease.

## Operating Context

- Terminal-first. Core loop: `warden claim` → `warden ui open/snapshot -i/press/fill/wait` → write `e2e/<name>.e2e.ts` with the same selectors → `warden e2e <suite>`. Also `warden dev` (dev client + own Metro port per worktree), `warden init` (scaffold an Expo app for warden), `warden affected` (flows a diff needs), `warden run` / `warden batch` (devices + ports for any script), `warden ls`, `warden capacity` / `queue`.
- Agent integration: `warden install` wires the embedded skill (via the `skills` CLI, any supported agent) and a SessionEnd cleanup hook (Claude Code, Codex).
- Repos declare projects, e2e suites and batch presets in `warden.config.ts` (`defineConfig`).
- Specs: `test("…", async ({ app, device, screen }) => { await expect(screen.getByTestId("x")).toBeVisible(); })`, run by `bun test --preload @delacour/warden-e2e/preload`; evidence under the batch dir (`failure.png`, `screen-at-failure.txt`, `trace.jsonl`, `results.jsonl`, `e2e-report.json`).
- Environments: macOS with Xcode (`xcrun simctl`), Android SDK (`adb`, `emulator`), Expo / EAS for app builds, GitHub Actions (install action), Orca-managed worktrees.

## Capabilities and Constraints

- `warden ui`: agent CLI over the spec driver: snapshot as `@eN` refs, selectors (`id= label= text= role= value=`), press/fill/scroll/gesture, wait/is/get, devtools; checks the lease on every call.
- `@delacour/warden-e2e`: TypeScript spec API (test/expect over `bun test`), iOS + Android driver, fixtures, devtools, failure artifacts.
- `warden e2e` / `affected`: suites in config, affected-spec selection from the git diff via the import graph, dev-client suites with a warden-owned Metro, multiple device legs, retries/passes, report.
- Leasing: iOS sims, Android emulators, physical Android phones and iPhones (opt-in `--physical`; never booted, shut down or given device conditions; an iPhone gets a build signed with your Apple team), TCP ports; a claim queue at `--max` or a runner's device cap (the RAM/CPU limits and `--priority` are turned off in this version: never claim capacity-aware booting); golden-image cloning for fast new sims; Expo-fingerprint app build reuse (installed → cache → EAS → local build); `gc`, `doctor`, self-update, tab completion.
- Only shuts down devices it created or the owner booted; foreign devices are read-only unless `--adopt`.
- Device conditions on simulators/emulators: network (`set`, `flap`, `fault`), location (`set`, `route`, `gpx`), clock, permissions, biometrics (Face ID / Touch ID on iOS sims, fingerprint on emulators); undone on release.
- Remote hosts (live): another Mac you own over ssh, no warden account: `warden host add|setup|doctor|attach|run|fetch|grant`, `warden claim ios|android --host <name>`, `warden dev --host <name>` (also on a runner or Warden Mac), `warden e2e <suite> --host <name>` (simulator / release builds, no dev client; also `warden run` / `batch --host`), `warden app install`, `warden view` (live desktop viewer, local or host lease). On a host's device `warden ui` does snapshot/press/fill/scroll/gesture/home/screenshot/logs. `warden ui` on a host has no device conditions (network, location, clock …) and no devtools (`eval`, `tree`).
- Organization runners (live, need `warden login`): `warden host enroll` (a Mac, or a Linux / WSL2 machine for Android only, joins with a one-time code from the web app: no ssh keys, no port open to the internet; without a Pro or Team plan up to 3, over Tailscale only), `warden host service|uplink|doctor|unenroll`, `warden claim ios --host auto` (least busy online runner, else a Warden Mac; also `--host <runner name>`).
- Warden Macs (live, need `warden login`, billed by the minute from credit): hosted Macs an organization shares, iOS only, started by a claim and stopped when idle: `warden claim ios --host cloud`, or what `--host auto` and `claim ios --remote` fall back to. `warden ui` and `warden e2e` drive them, and `warden dev ios --host cloud` runs a dev client there.
- Hosted devices (live, need `warden login`, billed from prepaid credit): `warden claim android --remote` leases a device from warden cloud (`claim ios --remote` is `--host auto`, and gets a hosted simulator only where no runner or Warden Mac can take it); `warden view` watches and drives it; `warden ui`, `warden e2e` and `warden dev` do not drive it yet (say so). Local sims and your own Macs stay free and need no account: keep the "no account" copy scoped to those ("no account for your own Macs"), never "no account" flat.
- Also live: `warden mcp` (the `ui_*` device verbs, which claim a device when you hold none, and debug and profile tools over stdio), `events`, `stats`, `perf`, `warden desktop` (dashboard of this Mac's leases, macOS), ephemeral sims deleted when idle (default on).
- Not built (never claim): HTTP API, published leasing client, MCP tools for suites, ports or hosts, driving a hosted cloud device with `warden ui` / `warden e2e` / `warden dev`, `warden ui` conditions or devtools on a host, crash reboot under the same lease, a pre-booted warm pool (opt-in `WARDEN_WARM=1` exists, undocumented). The open list is `COMPARE.gaps` in `src/lib/landing.data.ts`, rendered on the landing beside the comparison.
- Distribution: published on npm. `npm i -g @delacour/warden && warden install` (or `bunx` / `npx @delacour/warden install`); `@delacour/warden-e2e` as a dev dependency at the same version. macOS for iOS; Linux binary exists; no Windows.
- Repo is public: github.com/delacournz/warden. MIT.
- Docs site: Fumadocs + TanStack Start + Tailwind v4 in `apps/docs`; content in `content/docs/**/*.mdx`; every page also served as Markdown.

## Brand Commitments

- Name is lowercase `warden`, set as code/CLI.
- Own identity, independent of the Delacour studio brand; Delacour appears at most as a credit and as the npm scope.
- Voice: short declarative headlines with a hook, some split so the last words carry the accent ("Change the world *around the app.*"), one plain explanatory sentence under each; the agent is the actor ("your agent claims a simulator…"); verb-first capability lists; mechanism first, then the claim; candid about limits and experimental features; exact nouns and numbers over adjectives; coding agents addressed as a first-class audience ("For coding agents").
- warden's own runner and driver are named freely. Competitors are named only in the landing's one comparison section (07 compare) and the bench docs. Every claim about them is what their own site says, linked to that page and dated; a cell with nothing found reads "not found on its site", never "doesn't". warden's gaps and bench losses sit in the same section. `landing.test.ts` fails if a competitor is named anywhere else on the landing.
- Remote claims stay exact about their path: an ssh host needs no account, a runner (`--host auto`, `host enroll`) and a hosted device (`--remote`) need `warden login`, a hosted device and a Warden Mac are paid, and `warden ui` drives the Mac but not the hosted device yet. Say "warden cloud" only for the hosted path; never describe the relay on the landing (pricing, privacy and the runners guide must).
- Never borrow another tool's lines, section titles or card order. The landing was rewritten in Dec 2026 where it had drifted close to one.

## Evidence on Hand

- Parallel e2e run (salient, Oct 2026): 37 offline e2e specs of the Salient app across 5 leased iPhone 17 simulators in 3m25s wall time, 37/37 passing (one on retry), recorded as `public/demos/e2e/batch.*` video. Serial baseline on one simulator: 13m55s, 36/37. 4.1× (say "4×" or the two times, never rounded up). The app may be named.
- Framework benchmark (`content/docs/e2e/bench/data/ios-2026-10-25.json`, `packages/e2e-bench`): same 8 parity tests, same build, one fresh simulator per framework on EAS Workflows `macos-large`, no LLM. **Decision (2026-12-21): shown in the landing's compare section with warden's losses beside the wins (longest specs, more simulator CPU than argent, slow `fill`).** The bench's `tester-army` column is e2e.com's runner (`e2e` + `@e2e-dev/mobile`) and is labelled e2e on the landing, with its versions.
- Golden-image measurements: fresh create + first boot 146–239 s; clone of settled golden + boot 3.7 s + 11.9 s; 3 clones in parallel ~20 s; second boot of a pool device ~6.5 s.
- Real CLI help output and command surface (`apps/cli`), the skill (`skills/warden/`).
- Agent support is real for: any agent the `skills` CLI installs into (skill), Claude Code and Codex (skill + SessionEnd hook). Agent logos for a "Works with" strip must be the agents' own marks, not redrawn.
- Device-condition clips (Oct 2026), real simulator takes in `public/demos/<feature>/<clip>.{mp4,jpg}`: `biometrics/faceid`, `network/offline`, `network/fault`, `location/route`, `clock/trial`. Re-recorded with `bun run demo <feature>/<clip>`, never edited.
- Every landing claim lives in `src/lib/landing.data.ts` with its proof file; `landing.test.ts` holds commands, flags, numbers, links and clips to the code.
- No testimonials, users, company logos, stars or blog. Do not fabricate any. One exception: the Lazer Technologies logo ("Used by engineers at"), shown with the company's written permission. Any other logo needs the same.

## Product Principles

1. Never drive someone else's device — safety over convenience.
2. Close the loop: the agent verifies its own change on a real device, and the verification stays as a test.
3. Parallel by default: the suite's wall time, not one device's, is the number that matters.
4. Agents are first-class readers; everything must work as plain Markdown.
5. State mechanisms and measurements, not adjectives. Zero-config first.

## Accessibility & Inclusion

WCAG 2.2 AA for the site. Code samples legible and copyable; respect reduced motion (clips rest on their poster; the four HTML explainers rest on their last frame). Every explainer has a Pause control (WCAG 2.2.2), pauses off screen, and is one `role="img"` with the whole sequence in its label.
