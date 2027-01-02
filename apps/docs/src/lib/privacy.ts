import { gitConfig } from "./shared";

/**
 * The privacy policy, as data.
 *
 * Every claim here is about code somewhere else in the repository: a package
 * the site installs, a host the CLI fetches from, an event the server sends.
 * It lives apart from the page that renders it so `privacy.test.ts` can read
 * it, and hold each disclosure that names a package to the package being
 * installed, and each installed package known to phone home to a disclosure
 * naming it.
 *
 * Inline code and links use two marks, `` `code` `` and `[text](url)`, which
 * `rich-text.tsx` renders.
 *
 * Change `updated` with anything a reader would care about. The file's history
 * is public and the page links to it, which is the changelog.
 */

/** One thing that leaves a device, or stays on it. */
export type Disclosure = {
	/** What is sent or stored, in the reader's words. */
	what: string;
	/** Who receives it: a company, our own server, or the reader's own device. */
	to: string;
	/** Why, and for how long where that is known. */
	why: string;
	/** The `apps/docs` dependency that sends it, when one does. `privacy.test.ts` holds it to `package.json`. */
	source?: { package: string };
};

export type PrivacySection = {
	/** The anchor, so a link can land on one section. */
	id: string;
	title: string;
	/** Prose before the table. */
	body: readonly string[];
	disclosures?: readonly Disclosure[];
	/** Prose after the table. */
	after?: readonly string[];
};

const CONTACT = "chris@delacour.co.nz";
const MAIL = `[${CONTACT}](mailto:${CONTACT})`;
const HISTORY = `https://github.com/${gitConfig.user}/${gitConfig.repo}/commits/${gitConfig.branch}/apps/docs/src/lib/privacy.ts`;

export const PRIVACY = {
	updated: "2027-01-01",
	controller: "Delacour Limited",
	contact: CONTACT,
	title: "Privacy policy",
	description:
		"What the warden website, command-line tool and warden cloud send, where it goes and why. No adverts, no tracking across other sites.",
	lede: "warden is a command-line tool that leases simulators to coding agents, and this site documents it. warden cloud, which you opt into with `warden login`, adds hosted simulators and the account they need. None of it has adverts or tracking across other companies' sites. This page lists everything that leaves your device, where it goes and why.",
	glance: [
		"The website and the local CLI have no accounts. Only warden cloud, if you choose to log in, knows your email address.",
		"No adverts, no tracking across other companies' sites, and nothing is sold.",
		"The website counts visits with PostHog without cookies. PostHog sets a cookie and records your session only if you accept.",
		"The `warden` CLI sends anonymous usage data: which commands you run, never your code, file paths, device identifiers or IP address. It tells you the first time, and `warden telemetry disable` or `DO_NOT_TRACK=1` turns it off. Beyond that it talks to npm and GitHub to update itself, and to warden cloud only after you log in.",
		"Your settings, the site's light or dark choice and your answer to the cookie banner, stay on your device.",
	],
} as const;

export const PRIVACY_SECTIONS: readonly PrivacySection[] = [
	{
		id: "who-we-are",
		title: "Who we are",
		body: [
			`${PRIVACY.controller}, a company registered in New Zealand, runs \`warden.co.nz\` and the \`warden\` command-line tool, and is responsible for the personal information they handle. Write to ${MAIL} about anything on this page.`,
			"This page covers warden only. The studio site, `delacour.co.nz`, has [its own policy](https://delacour.co.nz/privacy).",
		],
	},
	{
		id: "the-website",
		title: "The website",
		body: [
			"`warden.co.nz` counts visits with PostHog, reached through our own address, `i.delacour.co.nz`. Until you choose Accept in the banner, PostHog stores nothing on your device and counts you without cookies. Choose Accept and PostHog keeps an identifier in a cookie and your browser's local storage, so a later visit is recognised as yours, and records your session: the pages you see, where you click and scroll, and what you type into search. Anything typed into a form field is masked before it leaves your browser.",
			"The site's fonts are served from our own address, so loading a page involves only the parties below.",
		],
		disclosures: [
			{
				what: "Each request: your IP address, your browser's user agent, the address of the page and the time",
				to: "Railway, which hosts the site",
				why: "To serve the page and keep the site running. Railway keeps these request logs for a limited period set by its plan.",
			},
			{
				what: "What you type into search, once you stop typing, how many pages it found, and which result you pick",
				to: "Our own server to answer it, and PostHog to count it",
				why: "Answered from an index held in memory, which does not log it. The query and its result count go to PostHog so we can see what people look for and what the docs are missing. Do not type anything personal into it.",
			},
			{
				what: "The pages you visit and what you do on them: where you click and move the mouse and how far you scroll, links you follow on this site and to other sites, files you open such as `llms.txt`, tabs you pick, questions you open, clips you expand, addresses that found no page, and when you copy a command, a prompt or a code sample, by button or by hand (which block, never the text you selected); the page you came from, your browser, operating system, device type, screen size and language, and your IP address",
				to: "PostHog, through our reverse proxy at `i.delacour.co.nz`",
				why: "To count visits, see how people use the docs and draw heatmaps of where they click. PostHog uses your IP address to work out an approximate location and, until you accept, to count you with a hash that changes every day instead of a cookie. If you accept, it also stores a random identifier in a cookie and in local storage (`ph_…`) that recognises your browser on a later visit; decline later and it deletes them.",
				source: { package: "posthog-js" },
			},
			{
				what: "Only if you accept: a recording of your visit, as the page's structure and your clicks, scrolling and typing over time, with every form field masked",
				to: "PostHog, through our reverse proxy at `i.delacour.co.nz`",
				why: "To watch how a reader moves through the docs and where they get stuck. Nothing is recorded until you choose Accept, and choosing Decline later stops it. The recording is of this site only.",
			},
			{
				what: "When a program rather than a browser reads `llms.txt`, `llms-full.txt` or a documentation page's Markdown: the address of the page read and which kind of program read it, as one label from a short fixed list worked out from its user agent, for example `claudebot` or `curl`, and `other` for anything not on the list; never the user agent itself",
				to: "PostHog, sent by our own server",
				why: "Coding agents run no scripts and see no banner, so our server counts these reads itself, up to 120 a minute; reads past that are served and not counted. It sends no IP address, language or other header; PostHog sees only our server's address.",
			},
			{
				what: "Your light or dark choice, and your answer to the cookie banner",
				to: "Your browser's local storage",
				why: "So the site remembers them. They are never sent to us.",
			},
		],
		after: [
			"A documentation page's Open menu can send that page to ChatGPT, Claude or another assistant. Nothing is sent unless you choose one, and then that service's own policy applies.",
		],
	},
	{
		id: "the-cli",
		title: "The command-line tool",
		body: [
			"The `warden` CLI needs no account for local use and runs on your own Mac or CI runner. It sends anonymous usage data, on by default: the first time it would send anything it prints a notice saying so, and `warden telemetry` shows whether it is on. Turn it off with `warden telemetry disable`, or by setting `DO_NOT_TRACK=1`, `DELACOUR_TELEMETRY_DISABLED=1` or `WARDEN_TELEMETRY_DISABLED=1`; any of the three also overrides a choice to turn it on. [What it collects, field by field,](/docs/reference/cli#telemetry) is in the CLI reference, and `DELACOUR_TELEMETRY_DEBUG=1` prints a request instead of sending it.",
			"Besides that, the only requests it makes beyond your machine are the ones below, plus warden cloud's once you log in (next section).",
		],
		disclosures: [
			{
				what: "Once per command: its name; the names, never the values, of the flags you typed; whether it ran with --json; whether it was for iOS or Android; how many e2e suites it was asked to run, never their names; whether it succeeded, failed or was cancelled, its exit code, how long it took, the class name of any error, and a fixed code for why it failed; your operating system, CPU, and Bun or Node version; whether it ran in CI or from a coding agent; how it was started; warden's version; a random machine ID and a random ID for the run; and a one-way hash of your git remote that stands for the project. Never your code, file or suite names, paths, bundle identifiers, simulator UDIDs, app names, URLs, remote URL, environment variable values, error messages or username",
				to: "Delacour's own server, `telemetry.delacour.co.nz`, which works out your country from the request, discards your IP address, and passes the event to PostHog",
				why: "To see which commands are used, on which platforms, from which CI systems and coding agents, and which commands fail. The IP address is used to answer the request and then dropped.",
			},
			{
				what: "A random machine ID, a random salt, your choice to turn telemetry on or off, and when you were shown the notice",
				to: "Your device only, `~/.config/delacour/telemetry.json`, a file shared with other Delacour command-line tools",
				why: "So warden recognises the machine across runs, remembers your choice and shows the notice once. Delete the file at any time; the next run makes a new ID.",
			},
			{
				what: "A version check and, if you update, a download: your IP address and the package requested",
				to: "npm, `registry.npmjs.org`, or whichever registry your package manager uses",
				why: "`warden update` asks the registry for the latest version and downloads it. The check runs only when you run the command, except on a machine enrolled as an organization runner: its background service, when it can update itself, checks by itself (a minute after connecting, about every six hours, and when a member claims a device) and installs what it finds. `warden host auto-update off` on that machine stops it.",
			},
			{
				what: "A download of the simulator helper or the device viewer: your IP address and the release asset requested",
				to: "GitHub, `github.com/delacournz/warden/releases`",
				why: "`warden update` and `warden doctor --fetch-helper` fetch the native helper that drives iOS simulators, and check it against the checksum the warden binary carries (a build from source uses the release's published checksum). The first `warden view` that opens the desktop viewer fetches the window that shows the device, checked against the release's published checksum.",
			},
			{
				what: "During a live `warden view`: a request for your public IP address and port, and nothing about the device or what it shows",
				to: "Cloudflare's public STUN server, `stun.cloudflare.com`",
				why: 'So the desktop viewer can reach a device on another network. The picture and your input go directly between your machines, never through Cloudflare, unless you are logged in to warden cloud and no direct path works (see warden cloud, below). `warden view --ice lan` (or `stream: { ice: "lan" }` in `warden.config.ts`) makes no such request.',
			},
			{
				what: "Simulator, emulator and app traffic",
				to: "Apple's and Google's tooling on your own machine, and your own app's servers",
				why: "warden runs `simctl`, `adb` and your app's dev server locally. What your app sends while it runs is governed by your app, not by warden.",
			},
			{
				what: "Leases, device records, build caches and e2e evidence",
				to: "Your own machine, under `~/.warden`",
				why: "So every agent and shell on the machine claims from one registry, and a failed spec leaves a screenshot and the screen tree to read. Delete the folder at any time.",
			},
		],
		after: [
			"`warden install` edits the configuration of the coding agents it finds on your machine, after showing a diff and asking. Those edits stay on your machine. What an agent then sends to its own provider is governed by that provider's policy.",
		],
	},
	{
		id: "warden-cloud",
		title: "warden cloud (hosted simulators)",
		body: [
			"warden cloud is optional. Nothing below happens until you run `warden login`. It runs hosted iOS simulators and Android emulators for your organization, through our own server, `api.warden.co.nz`, and a device provider, Revyl, that runs the devices for us. Warden Macs, the hosted Macs, run with Revyl too. We create and own a Revyl workspace for each organization, and its members can open Revyl's own dashboard from warden. An organization on a paid plan can connect its own Revyl workspace instead. Your Revyl account is governed by Revyl's terms and privacy policy.",
			"A machine your organization runs as a self-hosted runner sends nothing to warden cloud until someone runs `warden host enroll` on it with a code from the web app.",
		],
		disclosures: [
			{
				what: "Your email address and name, the organizations you create or join, and the login sessions on your machines",
				to: "Our own server, hosted by Railway",
				why: "So you can log in, share devices with your team and keep a session per machine. The session token is saved on your machine in `~/.warden/auth.json`, readable by you only. `warden logout` revokes it. We keep the account until you ask us to delete it.",
			},
			{
				what: "When you sign in with GitHub: your GitHub user id, username, primary verified email address and your account creation date",
				to: "GitHub, which signs you in through OAuth, and our own server, which keeps what it returns",
				why: "To create your account and tell whether your GitHub account is old enough (at least 30 days) for the free trial. We read nothing else from your GitHub account.",
			},
			{
				what: "A one-time sign-in code sent to your email address",
				to: "Resend, which delivers the email",
				why: "To check that the address is yours when you log in.",
			},
			{
				what: "When you top up credit or take a plan: your Stripe customer id, the amounts and whether each payment succeeded. Your card details go to Stripe and never to us",
				to: "Stripe, which takes the payment through Stripe Checkout, and our own server, which keeps the amounts and status",
				why: "To take payment, credit your balance and keep the records tax law requires. We never see or store a card number.",
			},
			{
				what: "Your organization's identifier and name, its owner's email address, its plan and top-ups, and the credit its devices, Macs and relay traffic use",
				to: "Autumn, our billing provider, through our own server",
				why: "To sell plans and top-ups, hand the payment to Stripe and keep your credit balance.",
			},
			{
				what: "A machine identifier: an HMAC-SHA256 of your operating system's machine id, keyed with the string `warden-machine-v1`. The machine id is `IOPlatformUUID` on macOS, `MachineGuid` on Windows and `/etc/machine-id` on Linux. The raw identifier never leaves your machine, and none is read when `CI` is set",
				to: "Our own server, which hashes it again with a secret pepper before keeping it",
				why: "Sent when you run `warden login`, with each hosted-device claim and when a claim asks for a Warden Mac. Fraud prevention: one trial per person, and no trial on a machine already used for one. Our lawful basis is legitimate interest in preventing abuse. The hash cannot be turned back into the machine id.",
			},
			{
				what: "Billing emails: your email address and the message, such as a low balance warning, credits exhausted or a receipt",
				to: "Resend, which delivers the email",
				why: "To tell you when your credit is running low or has run out, and to send receipts.",
			},
			{
				what: "The app builds you install on a hosted device or a Warden Mac, what you do on it (taps, typing, screenshots, logs, the screen itself) and how long each device runs",
				to: "Revyl, which runs the hosted devices, through our server",
				why: "To run the device and stream its screen to you. Each device stops when its lease ends or it sits idle. Revyl keeps session data for the period its own policy sets.",
			},
			{
				what: "During a live `warden view` while logged in: a request for short-lived TURN credentials and, with `--ice turn` or when your machines find no direct path, the stream's encrypted packets (the device's picture and your input)",
				to: "Our own server, which asks Cloudflare (`rtc.live.cloudflare.com`) for the credentials, and Cloudflare's TURN relay, `turn.cloudflare.com`",
				why: "So a live view works across strict NAT and firewalls. WebRTC encrypts the stream end to end, so the relay passes it on without being able to read it. `warden view --ice lan` makes no such request, and logged out `warden view` never asks for TURN.",
			},
			{
				what: "When you enroll a Mac, a Linux machine or a WSL2 distro as your organization's runner with `warden host enroll`: the one-time enrollment code, the warden version, the operating system and processor type (such as `darwin`, `arm64`), and the machine's total memory and number of performance and efficiency cores. No name: an organization owner or admin names the runner in the web app. Nothing else about the machine, its user or its files",
				to: "Our own server, hosted by Railway",
				why: "To add the machine to your organization and size how many devices it can run. The server answers with a host credential, saved on that machine in `~/.warden/hosts/uplink.token`, readable by you only, and never printed. The code works once and expires after 15 minutes. `warden host unenroll` deletes the credential on the machine; an organization admin removes the runner in the web app.",
			},
			{
				what: "While an enrolled runner is connected (`warden host uplink`): one outbound connection from the machine to the relay address it was enrolled with, authenticated with its host credential. When it connects it says the protocol version, the warden version, the operating system, the processor type and what it supports. Then it carries the commands your organization's members send to the runner and their output, and, when it changes, where the runner's own updates stand: a state, the newest version it found and a fixed reason code when an update failed. When Tailscale is connected on the machine, it also sends the machine's Tailscale address and port. For a runner set to Tailscale only, the commands and their output go straight between the laptop and the runner instead, and the connection carries a one-time check of who is connecting, the command's name, how long it took, the bytes each way and its exit code",
				to: "Our relay server, hosted by Railway",
				why: "So members of your organization can use the runner's simulators and emulators without opening it to the internet, and reach a Tailscale only runner at its address. The connection is kept up by a background service (`warden host service status`) until you run `warden host unenroll`. The relay sends back your organization's limits for the runner (device cap, memory and processor ceilings, exclusive use), which the machine stores and applies to members' claims, and whether the runner may update itself. The machine keeps the commands members ran, and who ran them, in `~/.warden/logs/host-activity.jsonl`, readable by its user only and never sent anywhere, so its owner can see them with `warden host logs`. A live view's video goes directly between machines (or through the TURN relay above), not through this connection; the screenshot page and `warden ui` calls do go through it.",
			},
			{
				what: "Every 15 seconds (give or take 3) while an enrolled runner is connected, a status report of counts, states and device models only: `enforced`, `host` (`totalMemGb`, `perfCores`, `effCores`), `budget` (`memMb`, `cpu`, `maxUnits`), `usage` (`memMb`, `units`, `ios.booted`, `android.booted`), `pressure`, `blocked` (`ios`, `android`), `queue` (`depth`, `byReason`), `measured` (`memUsedPct`, `cpuUsedPct`), `activeOwners`, `memberDevices` and `devices` (for each running simulator or emulator: `platform`, `model`, `os`, `state`, and `held`, the kind of session holding it, since when and, when a member of your organization holds it through warden, their warden user id). Reports are kept for 7 days. From a Warden Mac's reports, each device a member held (platform, model, system version, when it started and ended, and the member) is also kept in your organization's session history. Only owners and admins of the organization, and that member, are shown which member holds or held a device. No user names, labels, paths, process ids, device ids or names, or lease ids",
				to: "Our relay server, hosted by Railway",
				why: "So your organization sees whether the runner is online, how busy it is and whether it has room for another device, and so warden can route members to a runner with room. It stops when the connection ends.",
			},
			{
				what: "When our relay asks an enrolled Mac runner for its golden simulators, and as one it was asked to build moves on: the models it has one of, is building or failed to build, with a fixed reason code when a build failed, and the iPhone and iPad models its Xcode can make, by Apple's names, with their iOS version. No simulator ids, paths, logs or error text",
				to: "Our relay server, hosted by Railway",
				why: "So your organization can see which simulators the runner has ready and ask for another. `WARDEN_GOLDEN=0 warden host service start` on the runner turns it off.",
			},
			{
				what: "When you use your organization's runners from a laptop (`warden host ls`, `warden claim --host`, `warden host run`): your session token, to list the runners you can use, and for each command you run on one, your session token, your organization, a random identifier warden made for this laptop (kept in `~/.warden`, not the machine identifier above), the command with its arguments, and what the command reads and writes, such as an app build you install and the driver calls of `warden ui`",
				to: "Our own server, for the list, and our relay server, which passes each command to the runner (a Tailscale only runner gets it straight from your laptop, with a short-lived ticket instead of your session token); both hosted by Railway",
				why: "So the relay can check that you may use the runner and keep your leases apart from other members'. For each command it records who ran it, the command's name, how long it took and the bytes each way, which your organization's owners and admins see on the runner's page. It does not record the arguments or the data passed through.",
			},
			{
				what: "Your organization's name and identifier, and the email address of each member who opens Revyl's dashboard, the first time they open it. If your organization connects its own Revyl workspace, its owner's email address",
				to: "Revyl, which creates a Revyl account and workspace for your organization",
				why: "So you can sign in to Revyl's dashboard and see your organization's devices there. Revyl emails these addresses for its own account messages, such as invitations and sign-in links. If you already have a Revyl account, you approve the connection in Revyl first. Leaving a warden organization does not remove you from its Revyl workspace: ask us and we will have Revyl remove you.",
			},
		],
	},
	{
		id: "who-else",
		title: "Who else handles it",
		body: [
			"The companies above process this information for us under their own terms. They are based in the United States, so it is processed there:",
			"[Railway](https://railway.com/legal/privacy) for hosting the website, the telemetry server and warden cloud's server, [PostHog](https://posthog.com/privacy) for the website's visit counts and recordings and the CLI's usage data, [npm](https://docs.npmjs.com/policies/privacy) for the CLI's updates, [GitHub](https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement) for the helper and viewer downloads and warden cloud sign-in, [Cloudflare](https://www.cloudflare.com/privacypolicy/) for the live view's STUN request and, with warden cloud, its TURN relay, and, for warden cloud only, [Revyl](https://revyl.ai/privacy) for the hosted devices, [Resend](https://resend.com/legal/privacy-policy) for sign-in and billing emails, [Autumn](https://useautumn.com/privacy) for plans and credit balances and [Stripe](https://stripe.com/privacy) for payments.",
			"We do not sell or rent anything to anyone, and we do not share it with anyone else unless the law requires us to.",
		],
	},
	{
		id: "why",
		title: "Why we use it",
		body: [
			"Only to run the website, the CLI and warden cloud, to count how many people use them, to see which pages, searches and CLI commands get used and where readers get stuck, and to fix what breaks. We do not combine it with anything else, and we do not use it to identify, profile or advertise to anyone.",
			"If UK or EU data protection law applies to you, our lawful basis is our legitimate interest in running and improving these services, which we have weighed against your interests given how little is collected. That covers PostHog's cookieless counting and the CLI's usage data, which you can switch off in one command. For a warden cloud account, it is the contract to provide the service you signed up for. For PostHog's cookie, local storage and session recording, it is your consent, which you can withdraw at any time from Cookie settings at the foot of the home page.",
		],
	},
	{
		id: "how-long",
		title: "How long it is kept",
		body: [
			"What stays on your device is there until you clear it. The CLI's usage events are kept on our server for 180 days, after which only daily totals remain, with no machine or project IDs in them. A warden cloud account is kept until you ask us to delete it, which also ends its hosted devices. An organization's session history, including which member held which device on a Warden Mac, has no end date: it is kept for as long as the organization is, and a session loses its member's name when that member's account is deleted. Railway, PostHog, npm, GitHub, Cloudflare, Stripe, Autumn, Revyl and Resend keep what they receive for the periods their own policies set, linked above.",
		],
	},
	{
		id: "your-rights",
		title: "Your rights",
		body: [
			`Under New Zealand's Privacy Act 2020 you can ask to see personal information we hold about you and to have it corrected. If you are in the UK or the EU you can also ask us to delete it, to restrict or object to how it is used, or to give you a copy. Write to ${MAIL}.`,
			"Apart from a warden cloud account, nothing we receive has your name on it, so we may not be able to find information about you in particular. Declining in the cookie banner is the surest way to stop a recording. For the command-line tool, `warden telemetry disable` stops it, and deleting `~/.config/delacour/telemetry.json` discards its random machine ID, the only handle we would have to find anything about you.",
			"If you are unhappy with how we have handled a request, you can complain to New Zealand's [Office of the Privacy Commissioner](https://www.privacy.org.nz), the UK's [Information Commissioner's Office](https://ico.org.uk/make-a-complaint/) or the data protection authority where you live.",
		],
	},
	{
		id: "children",
		title: "Children",
		body: [
			"warden is a tool for software developers and is not directed at children. We do not knowingly collect information from anyone under 16.",
		],
	},
	{
		id: "changes",
		title: "Changes to this page",
		body: [
			`When this page changes, the date at the top changes with it. Every earlier version is public in [the repository's history](${HISTORY}).`,
		],
	},
];
