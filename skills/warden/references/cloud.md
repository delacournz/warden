# warden cloud (hosted devices, credits)

**Read this when** you log in to warden cloud, lease a hosted device, check or buy credit, or a claim fails for lack of it.

**Contents:** Account · Credits · Hosted devices · Errors

Hosted iOS / Android devices you lease like a local sim. Local sims and emulators stay free; hosted ones draw down the organization's prepaid credit.

Terms: **warden cloud** = the service. **hosted device** = one hosted simulator or emulator (`remoteId`). **Warden Mac** = a hosted Mac the organization shares (hosts.md "Warden Macs", [site](https://warden.co.nz/docs/sims/warden-macs)); a claim never creates one, an owner or admin adds a cloud runner once in the web app. To be sure of a Warden Mac use `--host cloud`.

## Account

| Need | Command |
|---|---|
| log in (a person, once per machine) | `warden login` (`--no-browser` prints the code; `--api-url <url>` for staging; `--org <slug\|id>` = default org, no prompt; `--json` → `{ account, apiUrl, user, organization, profiles: [{ account, organization }], machine }`) |
| login's orgs | none → at a terminal, offers to create one in the browser (declining keeps the login); else notes `warden org create`. One org → used. Several → a terminal asks which is the default; no terminal / `--json` → the session's active org, else the first. That org is made active and saved on the account; every other org is saved as a profile: account named by its slug, same session (`--account <slug>` or `warden org link <slug> --account <slug>`). An existing account of another user / api is never overwritten (warning). Unknown `--org` → exit 1, nothing saved |
| who am I, balance | `warden whoami [--json]` → account, org, remote status, `billing: { balanceUsd, ratePerMinuteUsd, estMinutesLeft, lowBalance, trial: { state, amountUsd }, billingUrl }` (`null` when billing can't be read) |
| hosted device approval | `remote.state: awaiting_approval` = the org owner must approve warden's hosted devices once; `warden whoami` prints `approve hosted devices with code <code>  <uri>` (`--json`: `remote.approval: { userCode, uri, expiresAt }`, owner only). Devices can't start until a person opens the link and approves |
| hosted device dashboard | a person opens it from warden's web dashboard (`remote.dashboard: true`) and signs in themselves; agents never need it |
| organizations | `warden org list` (`*` = the org this directory uses) · `warden org use <org> [--account <name>]` (that account's fallback org) · `warden org create [--no-browser] [--account <name>] [--json]` → `{ organization, account, saved }` |
| create an org | only a person can, in the web app. At a terminal `warden org create` opens the page (it signs them in first), waits for the organization and saves it on the account; not logged in = it logs in as `--account` / `WARDEN_ACCOUNT` / `default`, never over a login saved for another server (exit 1: pass a new `--account <name>`), and exits 1 when that ends in no organization. No terminal / `--json` → exit 1 with the page: give the person that link, then run it again, which takes the new org (`saved: true`; `false` with `WARDEN_TOKEN`). An account already in one → exit 1 (`warden org use <slug>`) |
| more accounts | `warden login --account <name>` (name: `[a-z0-9-]`, ≤32; first login = `default`, and becomes the default) · `warden account [list] [--json]` (`*` default, `>` this directory) · `warden account default <name>` · `warden account rm <name>` |
| bind a directory to an org | `warden org link [org] [--account <name>] [--path <dir>] [--remote] [--json]`: default target = git top-level of cwd (else cwd); `--path` for a parent dir (every worktree under it matches); `--remote` = any checkout of `origin`. Longest path wins; path beats remote. No `<org>` = picker at a terminal (agents must pass one) |
| list / remove links | `warden org links [--json]` (`*` = the link matching cwd) · `warden org unlink [--path <dir>\|--remote]` |
| log out | `warden logout` (the account this directory uses) · `--account <name>` · `--all` → `--json` `{ loggedOut, revoked, kept, accounts }`; `kept: true` = another account (an org profile from the same login) still uses the session, so it was not revoked |
| CI | `WARDEN_TOKEN` (+ `WARDEN_API_URL`, `WARDEN_ORG`); no login, no machine id |

### Which account and org a command uses

Account: lease (release / heartbeat / view of a remote lease use what it was claimed under) > `WARDEN_ACCOUNT=<name>` > `warden org link` match > default account.
Org (sent as `X-Warden-Organization`): lease > `WARDEN_ORG=<slug|id>` > link > the account's `org use` org > the session's active org.
`warden whoami` prints `account <name>  via <path|remote|WARDEN_ACCOUNT|default>`; `--json` adds `account`, `accountVia`, `orgVia` (`lease` `env` `link` `account` `session`), `link`. Links live in `$WARDEN_HOME/links.json`, accounts in `$WARDEN_HOME/auth.json` (an old single-login file reads as account `default`).

`warden login` also registers this machine: the CLI hashes the OS machine id (`HMAC-SHA256("warden-machine-v1", id)`; macOS IOPlatformUUID, Windows MachineGuid, Linux `/etc/machine-id`) and sends only the hash. `machine` in the `--json` output: `registered` · `none` (no id, e.g. `CI` set) · `failed` (warning; paid use still works).

## Credits

- Hosted device: $0.10 per device-minute by default (`warden billing` shows the current rate), billed per second from start to stop (boot counts). Prepaid only.
- Warden Mac: $0.10 per minute, billed per second while it runs, boot and idle time included (a start that never comes online is free). Idle timeout 2 min by default (1-60, owner / admin), then about 2 more minutes to stop, billed. Its saved disk: $0.08 per GB a month, deleted after 30 days without a start. Starting one needs 10 minutes of credit per running Mac plus one more.
- Expiry: top-up credit never expires. Plan credit resets monthly, no rollover.
- Plans: Free $0 (1 hosted device and 1 Warden Mac at once) · Pro $29 a month (120 device-minutes of credit = $12, 3 devices, 1 Mac, 25 GB relay) · Team $99 a month (500 = $50, 10 devices, 4 Macs, 150 GB relay). Relay past the allowance $0.10 per GB. Own runners: 3 without a plan (Tailscale only), 50 with Pro or Team.
- Top-ups $10-$500. A first top-up of $15 or more adds $5, once.
- Free trial: $2 per person, held until the first claim of a hosted device or a Warden Mac from a machine you ran `warden login` on (both send the machine hash). A machine that already had a trial gets none (paid credit still works).
- At ~2 min left: heartbeats warn, the viewer shows a low-balance banner. At $0 warden cloud stops hosted devices and Warden Macs; the viewer shows "You've run out of credits" with **Top up**.

| Need | Command |
|---|---|
| balance, minutes left, trial, ledger | `warden billing [--limit <n>] [--json]` (default 10 entries, 1..100) → `{ billing, ledger: [{ id, kind, amountUsd, createdAt }] }`; kinds `grant` `grant_revoked` `topup` `topup_bonus` `subscription_grant` (plan credit) `usage` `hosted_usage` (hosted-device use that did not go through warden) `refund` `dispute` `adjust` (unknown → `other`) |
| buy credit | `warden billing --top-up <amount>` ($10–$500, whole cents) opens Stripe Checkout; no amount = pick $10 / $20 / $50 at a terminal (agents must pass one). `--no-browser` prints the link. `--json` → `{ amountUsd, checkoutUrl, opened }` (`opened: false` and the link only printed, here and in `warden login`, when it is not `https:` or `http:` to this machine). Owners and admins only |

## Hosted devices

- `warden claim ios --remote` is `--host auto`: a runner of the organization, else a Warden Mac (hosts.md "Warden Macs"), and answers a host lease (`udids`, no `remoteIds`) that `warden ui` / `e2e` drive. The rest of this section is the hosted device: `android --remote`, and `ios --remote` when no runner has room and Warden Macs are not offered to the organization, at first or when the Mac it got is stopping, or when the runner list cannot be read (a server error; an expired login still exits 15) (one stderr line says so; JSON then has `remoteIds`, no `udids`, so check which you got).
- `warden claim android --remote --json` → `{ leases: [{ leaseId, remote: true, remoteId, platform, name }], remoteIds }`; one device per claim (`--profile` = model, `--runtime` = OS). Sends the machine hash as `X-Warden-Machine` when there is one.
- `warden ui` can't drive it yet: a `remoteId` in `--udid` / `--serial` / `WARDEN_UDID` is refused with `<id> is not a device on this Mac` (`usage`; another owner's: `device_foreign`), with `--claim` too.
- `release` / `heartbeat` stop / extend it like any lease. `heartbeat` warns `low balance ($0.30 left)` and `stopped: out of credits`.
- A device warden cloud stopped: `warden ls` shows `stop_reason: <reason>` in STATE (`--json`: `stopReason` on the lease); `warden release --json` → `remoteStopReasons: { <remoteId>: <reason> }`. Reasons: `user` `idle` `credits_exhausted` `error`.
- A person watches or drives it: `warden view [leaseId|remoteId] [--watch] [--detach] [--json]` or `claim --remote --view` (macOS, Windows). `WARDEN_VIEWER_PATH` = a local build, `WARDEN_VIEWER_URL` = release mirror. Agents never need it. `claim --remote --view --json` prints the claim document on one line, then stays in the viewer. A local or host lease streams live in the same viewer (`warden view <leaseId>`, hosts.md); while logged in its `--ice auto` adds warden cloud TURN as a fallback path, and `--ice turn` (relay only) requires it.
- Attached viewer: closing the window asks **Keep running** (device and lease stay, lease TTL applies; reopen with `warden view`) or **Shut down device** (stops it, releases the lease). Ctrl+C in the terminal = shut down + release. `--json` then adds `released: true, remoteStopped`. `--detach` (drive scope) asks too: **Shut down device** stops it from the window, but the lease stays (`stop_reason: user`) until `warden release <leaseId>` or gc; a detached `--watch` window just closes.

## Errors (`--json` failure `error.code`)

| Code | When | Fix |
|---|---|---|
| `credits_exhausted` | claim of a hosted device or a Warden Mac with no balance (HTTP 402); `error.billingUrl` = top-up page | A person runs `warden billing --top-up <amount>` (or opens `billingUrl`), then claim again |
| `machine_required_for_trial` | balance 0, trial waiting for a machine check (e.g. from CI) | `warden login` on your own machine and claim from there, or top up |
| `billing_role` | `--top-up` by a member | Ask an owner or admin |
| — `<dir> is linked to account <a>; run warden login --account <a>` | a link (or `WARDEN_ACCOUNT`, or a lease) names an account not logged in here | A person runs `warden login --account <a>`, or `warden org unlink` |
| — `not a member of <org>` / HTTP 403 `NOT_A_MEMBER` | the linked / `WARDEN_ORG` org isn't one of the account's | `warden org list --account <a>`, then relink |
