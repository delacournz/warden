/**
 * Every claim the landing makes, as data. A sentence here is a promise about the CLI, so each row and answer carries
 * the file that keeps it (`proof`) and `landing.test.ts` holds the copy to the code: every `warden` command and flag it
 * names must be in the warden skill (which `skill-coverage.test.ts` holds to the CLI), every number to the constant it
 * quotes, every link to a docs page that exists.
 *
 * A claim is `live`: it names the source file that does it, and a line about a command also names the docs page that
 * carries that full command. Nothing here is announced ahead of the code.
 *
 * Text fields are `RichText`: `` `code` `` and `[text](url)` only.
 */

/** A shipped claim and the file whose behaviour it describes. Repo-relative. */
export type LiveProof = { status: "live"; source: string };

const live = (source: string): LiveProof => ({ status: "live", source });

/** A hairline row: the command it names as a chip, a title, one or two sentences and the docs page that says more. */
export type Claim = {
	title: string;
	command: string;
	body: string;
	/** Docs page under `/docs/`, e.g. `sims/leases`. */
	href: string;
	proof: LiveProof;
};

/** One recorded clip: a real simulator driven by the commands its caption names. */
export type Clip = {
	id: string;
	tab: string;
	title: string;
	caption: string;
	/** Under `public/`, without extension: `.mp4` and `.jpg` sit beside each other. */
	src: string;
	href: string;
	proof: LiveProof;
};

export type Faq = { q: string; a: string; proof?: LiveProof };

/** A line about a remote path: what it does, the full command it names (flag and value together), its docs page and source. */
export type RemoteClaim = { text: string; command: string; href: string; proof: LiveProof };

/** A numbered section head: `01 · anywhere`, a display title whose tail is in the accent voice, one sentence. */
export type SectionCopy = { n: string; name: string; title: string; accent: string; lede: string };

export type DocsLink = { to: string; text: string };

/** One job of the four the CLI replaces: the job, the command that does it, one line, and where it is kept. */
export type StackJob = { job: string; command: string; line: string; href: string; proof: LiveProof };

export const HERO = {
	pill: "open source · MIT · iOS + Android",
	lede: "An AI agent toolkit for React Native and Expo. Each agent claims its own iOS simulator or Android emulator, drives the app, debugs it and keeps what it checked as E2E tests that run on every device at once.",
	stackLabel: "one CLI · four jobs",
	stack: [
		{
			job: "Simulator locking",
			command: "warden claim",
			line: "one lease per device, machine-wide",
			href: "sims/leases",
			proof: live("apps/cli/src/claim-flags.ts"),
		},
		{
			job: "Device control",
			command: "warden ui",
			line: "read, tap, type, assert",
			href: "sims/ui",
			proof: live("apps/cli/src/commands/ui.ts"),
		},
		{
			job: "Remote devices",
			command: "--host",
			line: "a device on another Mac or hosted",
			href: "sims/hosts",
			proof: live("apps/cli/src/commands/host.ts"),
		},
		{
			job: "E2E framework",
			command: "warden e2e",
			line: "specs on N devices at once",
			href: "e2e/how-it-works",
			proof: live("apps/cli/src/commands/e2e.ts"),
		},
	] satisfies readonly StackJob[],
	stackNote: "No daemon, and no account for your own Macs: leases are rows in one sqlite file.",
	installNote: "Installs the CLI and the skill for every agent it finds.",
	primary: { to: "getting-started/quickstart", text: "Get started" },
	secondary: { anchor: "#anywhere", text: "See it on another Mac" },
} as const;

/**
 * The hero's lease flow (illustrative): three agents, two Claude Code sessions and Codex, claim at once on a Mac with
 * `--max 2`, each claim a transaction in `warden.db`. The third queues until Codex releases, or, with a host added,
 * claims on that Mac over ssh with `--host`.
 */
export const LEASE_FLOW = {
	label:
		"Three agents, two Claude Code sessions and Codex, claim simulators at once on one Mac, each with --max 2. Each claim becomes a row in one sqlite file, warden.db, and a simulator boots and is leased to that agent. The third claim queues until Codex releases its simulator, or, with a second Mac added over ssh, claims there with --host instead.",
	agents: [
		{ via: "CLI", agent: "claude code", worktree: "feature/checkout", command: "warden claim ios --max 2 --json" },
		{ via: "SKILL", agent: "codex", worktree: "fix/login-crash", command: "warden claim ios --max 2 --json" },
		{ via: "CLI", agent: "claude code", worktree: "spike/maps", command: "warden claim ios --max 2 --json" },
	],
	local: {
		name: "this Mac",
		note: "--max 2",
		devices: ["iPhone 17 #1", "iPhone 17 #2"],
	},
	host: { name: "studio", note: "over ssh · --host studio", devices: ["iPhone 17 #1", "iPhone 17 #2"] },
	hostCommand: "warden claim ios --host studio --json",
	releaseCommand: "warden ui close --release",
	db: "~/.warden/warden.db",
	modes: { one: "One Mac", host: "Plus a host · --host" },
	caption:
		"Illustrative. Each claim is a transaction in one sqlite file. At `--max 2` the third waits for a free simulator, or claims one on another Mac with `--host`.",
} as const;

export const ANYWHERE = {
	n: "01",
	name: "anywhere",
	title: "A simulator on another Mac,",
	accent: "driven from yours.",
	lede: "Add a Mac you own over ssh and claim on it with `--host`. `warden ui`, `warden dev`, `warden e2e` and `warden view` work on that device from your laptop, Linux and WSL included.",
	laptop: { name: "your laptop", note: "macOS · Linux · WSL" },
	studio: { name: "studio · Mac mini", note: "warden view" },
	lines: [
		"$ warden host add studio --ssh me@studio.local",
		"$ warden host setup studio",
		"$ warden claim ios --host studio --json",
		'{"leases":[{"leaseId":"…","host":"studio","name":"iPhone 17"}]}',
		"$ warden view",
	],
	viewer: ["iPhone 17 · leased to you", "live over WebRTC", "click to tap, keys to type"],
	waiting: "waiting for a claim…",
	label:
		"A laptop terminal adds a Mac called studio over ssh, sets it up and claims an iOS simulator on it with --host studio. warden view then shows that simulator live on the laptop, where clicks tap and keys type.",
	caption:
		"Illustrative. The host grants your laptop's ssh key a forced `warden` command, and an ssh host needs no warden account.",
	points: [
		"Watch and drive it live in `warden view`.",
		"Run a dev client there with `warden dev ios --host studio`; Metro stays on your laptop.",
		"Run a suite on it with `warden e2e <suite> --host studio`, on a simulator or release build.",
		"A CI runner joins as a host with `warden host attach`.",
	],
	limits: "`warden ui` doesn't reach these on a host yet: device conditions (network, location, clock) and devtools.",
	remote: [
		{
			text: "`warden claim ios --host auto` takes your organization's least busy runner, after `warden login`. When none can take it, it claims on a Warden Mac, a hosted Mac billed by the minute.",
			command: "warden claim ios --host auto",
			href: "sims/runners",
			proof: live("apps/cli/src/hosts/cloud.ts"),
		},
		{
			text: "`warden claim android --remote` leases a hosted emulator from warden cloud after `warden login`, billed from prepaid credit. `warden view` drives it; `warden ui` doesn't yet.",
			command: "warden claim android --remote",
			href: "sims/remote",
			proof: live("apps/cli/src/remote/claim.ts"),
		},
		{
			text: "`warden host enroll` makes a Mac, or a Linux machine for Android, an organization runner with a one-time code from the web app: no ssh keys, no port open to the internet.",
			command: "warden host enroll",
			href: "sims/runners",
			proof: live("apps/cli/src/hosts/enroll.ts"),
		},
	] satisfies readonly RemoteClaim[],
	link: { to: "sims/hosts", text: "Remote hosts" },
} as const;

/** A company whose engineers use warden, shown with its written permission (PRODUCT.md's one exception). */
export const LOGOS = {
	label: "Used by engineers at",
	companies: [{ name: "Lazer Technologies", url: "https://www.lazertechnologies.com/" }],
} as const;

/** Agents with a real install path: the skill via the `skills` CLI, and the SessionEnd hook for two of them. */
export const WORKS_WITH = {
	title: "Works with the agent you already run.",
	agents: [
		{ name: "Claude Code", mark: "claude", hook: true },
		{ name: "Codex", mark: "openai", hook: true },
		{ name: "Cursor", mark: "cursor", hook: false },
		{ name: "GitHub Copilot", mark: "githubcopilot", hook: false },
		{ name: "Gemini CLI", mark: "googlegemini", hook: false },
		{ name: "OpenCode", mark: "opencode", hook: false },
		{ name: "Windsurf", mark: "windsurf", hook: false },
		{ name: "Zed", mark: "zedindustries", hook: false },
	],
	note: "Every agent the skills CLI supports gets the warden skill. +hook: Claude Code and Codex also get a SessionEnd hook that releases what the session held.",
} as const;

export type BoardRow = {
	agent: string;
	worktree: string;
	device: string;
	port: string;
	build: string;
	state: "leased" | "queued";
};

export const CLAIM = {
	n: "02",
	name: "claim",
	title: "Ask for a simulator.",
	accent: "Nobody else gets it.",
	lede: "Every agent, worktree, CI job and shell on the Mac claims from one sqlite file. Each claim is a transaction, so two agents asking at once are served in turn and never share a device.",
	board: [
		{
			agent: "Claude Code",
			worktree: "feature/checkout",
			device: "iPhone 17",
			port: ":8081",
			build: "3f9a1c · cache",
			state: "leased",
		},
		{
			agent: "Codex",
			worktree: "fix/login-crash",
			device: "iPhone 17",
			port: ":8082",
			build: "3f9a1c · cache",
			state: "leased",
		},
		{
			agent: "Cursor",
			worktree: "feature/dark-mode",
			device: "Pixel 9 emulator",
			port: ":8083",
			build: "b72e04 · local",
			state: "leased",
		},
		{
			agent: "you",
			worktree: "main",
			device: "iPhone 17 Pro",
			port: ":8084",
			build: "3f9a1c · installed",
			state: "leased",
		},
		{
			agent: "Gemini CLI",
			worktree: "feature/search",
			device: "next free device",
			port: "—",
			build: "—",
			state: "queued",
		},
	] satisfies readonly BoardRow[],
	caption:
		"Illustrative. Three worktrees share a native fingerprint, so one cached build serves all three; the fifth claim waits for a free device.",
	rows: [
		{
			title: "Held until it lets go",
			command: "--ttl 30m",
			body: "A lease lasts 30 min, or 5 min for a bare agent claim. `warden run`, `dev` and `e2e` heartbeat every 30 s and release on exit.",
			href: "sims/leases",
			proof: live("packages/core/src/config.defaults.ts"),
		},
		{
			title: "Booted when none is free",
			command: "warden capacity",
			body: "Nothing free that fits? warden boots or creates one, and shuts it down again once it sits idle. `warden capacity` shows what is running and what each device costs the Mac.",
			href: "sims/capacity",
			proof: live("packages/core/src/capacity.ts"),
		},
		{
			title: "Waits, not failures",
			command: "--wait 30m",
			body: "At your `--max`, or a shared runner's device cap, a claim waits for a device to free up instead of failing. `--no-wait` fails at once.",
			href: "sims/capacity",
			proof: live("packages/core/src/claim.ts"),
		},
		{
			title: "Cloned in seconds",
			command: "warden golden",
			body: "New iOS simulators clone from a settled golden image: 3.7 s plus an 11.9 s boot, against 146–239 s from scratch.",
			href: "sims/golden-images",
			proof: live("packages/core/src/golden/golden.ts"),
		},
		{
			title: "Ports and builds too",
			command: "warden port claim",
			body: "Metro ports lease like devices. App builds are cached by native fingerprint, so a native change builds once for every worktree.",
			href: "sims/app-builds",
			proof: live("apps/cli/src/commands/port.ts"),
		},
		{
			title: "Real phones, opt in",
			command: "--physical",
			body: "Plugged-in Android phones and iPhones lease the same way. warden never boots or shuts one down, and sets no conditions on it.",
			href: "sims/physical-devices",
			proof: live("skills/warden/references/physical.md"),
		},
	] satisfies readonly Claim[],
	link: { to: "sims/leases", text: "How leases work" },
} as const;

const DRIVE_SAMPLE = `# your agent, on its own simulator
$ warden claim ios --json
$ warden ui open com.example.app
$ warden ui snapshot -i
@e1 [textbox] "Add a todo" id=todo-input value="" enabled hittable
@e2 [button] "Add" id=todo-add enabled hittable
$ warden ui fill @e1 "Write e2e specs"
$ warden ui press @e2 --settle
$ warden ui wait text="Write e2e specs"`;

const MCP_SAMPLE = `$ claude mcp add warden -- warden mcp
# tools your agent calls while warden dev runs
metro_logs      Metro's bundle errors
app_console     the app's console
app_exceptions  uncaught errors, symbolicated
app_network     requests, status and timing
app_tree        the React component tree
profile_start   a CPU or React profile
# ui_open can claim a device; running specs stays on the CLI`;

const KEEP_SAMPLE = `import { expect, test } from "@delacour/warden-e2e";

test("add a todo", async ({ screen }) => {
  await screen.getByTestId("todo-input").fill("Write e2e specs");
  await screen.getByTestId("todo-add").tap();
  await expect(screen.getByText("Write e2e specs")).toBeVisible();
  await expect(screen.getByTestId("remaining")).toHaveText("2 left");
});`;

export const DRIVE = {
	n: "03",
	name: "drive",
	title: "Your agent reads the screen",
	accent: "and works the app.",
	lede: "`warden ui` turns the screen into `@e` refs the agent can press, fill and wait on, on the device its lease names and no other.",
	sample: DRIVE_SAMPLE,
	mcp: MCP_SAMPLE,
	spec: { label: "e2e/add-todo.e2e.ts", code: KEEP_SAMPLE },
	phone: { title: "Todos", field: "Add a todo", button: "Add", first: "Buy milk", added: "Write e2e specs" },
	tabs: { term: "terminal", spec: "e2e/add-todo.e2e.ts", mcp: "warden mcp", clip: "recorded" },
	label:
		"A terminal on the left types warden ui commands; a phone on the right shows the app. After snapshot -i, the text field and the Add button get refs @e1 and @e2. fill types into the field, press taps Add, and the new todo appears in the list.",
	caption: "Illustrative, typed from the sample above. The recorded tab is a real simulator.",
	clip: {
		src: "/demos/agent/loop",
		label:
			"warden ui reads the sign-in screen, fills it, presses submit and waits for the todos screen on a leased simulator.",
	},
	points: [
		"Select by `id=`, `label=`, `text=`, `role=` or a ref from `snapshot -i`.",
		"`wait`, `is` and `get` exit 0 or 1, so every check is a command.",
		"Swipe, long-press, pinch and rotate with `warden ui gesture`.",
		"Read Metro logs, exceptions, network and the React tree with `warden ui logs`, `network log` and `tree`, or over `warden mcp`.",
	],
	link: { to: "sims/ui", text: "Drive a device" },
} as const;

/** Section 04. Named `DEVICE_CONTROL` too: the docs' `<DemoTabs>` read the same clips (`source.ts`). */
export const VERIFY = {
	n: "04",
	name: "verify",
	title: "Change the world",
	accent: "around the app.",
	lede: "Take it offline, break one host, move the GPS, jump the clock or fail Face ID, from a spec or a terminal, on a leased simulator. The app runs unmodified, and warden undoes every condition when the lease ends.",
	clips: [
		{
			id: "biometrics",
			tab: "Face ID",
			title: "Fail Face ID, then match it.",
			caption:
				"`warden ui biometrics fail` and `match` answer the real system prompt. Face ID and Touch ID on simulators, fingerprint on emulators, enrolled with `warden claim --biometrics`.",
			src: "/demos/biometrics/faceid",
			href: "sims/conditions/biometrics",
			proof: live("skills/warden/references/ui.md"),
		},
		{
			id: "network",
			tab: "Network",
			title: "Pull the plug.",
			caption:
				"`warden ui network set offline`, `edge`, `online`: the app's own requests are shaped, nothing else on the Mac slows down.",
			src: "/demos/network/offline",
			href: "sims/conditions/network",
			proof: live("packages/core/src/netproxy/proxy.ts"),
		},
		{
			id: "fault",
			tab: "One host",
			title: "Break one host.",
			caption:
				"`warden ui network fault <host> reset`: requests to that host fail while Wi-Fi still reads connected. `--clear` brings it back.",
			src: "/demos/network/fault",
			href: "sims/conditions/network",
			proof: live("packages/core/src/netproxy/proxy.ts"),
		},
		{
			id: "location",
			tab: "Location",
			title: "Drive the GPS.",
			caption:
				"`warden ui location route` plays fixes out of a 150 m geofence; the app gets them from plain `expo-location`.",
			src: "/demos/location/route",
			href: "sims/conditions/location",
			proof: live("skills/warden/references/ui.md"),
		},
		{
			id: "clock",
			tab: "Clock",
			title: "Fast-forward the clock.",
			caption:
				"`warden ui clock advance 10d` expires a 14-day trial; `reset` brings real time back. The app reads `Date.now()`.",
			src: "/demos/clock/trial",
			href: "sims/conditions/clock",
			proof: live("skills/warden/references/ui.md"),
		},
		{
			id: "camera",
			tab: "Camera",
			title: "Point the camera at anything.",
			caption:
				"`warden ui camera set qr-hello.png` feeds an image into the app's real camera preview; `warden ui wait text \"hello\"` sees the app's own scanner read the QR.",
			src: "/demos/camera/qr",
			href: "sims/conditions/camera",
			proof: live("skills/warden/references/ui.md"),
		},
		{
			id: "a11y",
			tab: "Accessibility",
			title: "Audit the screen.",
			caption:
				"`warden ui a11y audit` flags a broken control and passes the good screen; `warden ui a11y set --text-size accessibility-large --bold` grows the text.",
			src: "/demos/a11y/audit",
			href: "sims/conditions/accessibility",
			proof: live("skills/warden/references/a11y.md"),
		},
		{
			id: "events",
			tab: "Push",
			title: "Send a push to the app.",
			caption:
				'`warden ui push payload.json` delivers a notification payload to the running app on an iOS simulator; `warden ui wait text "Order shipped"` sees the app\'s handler receive it.',
			src: "/demos/events/push",
			href: "sims/conditions/events",
			proof: live("skills/warden/references/ui.md"),
		},
	] satisfies readonly Clip[],
	perf: {
		title: "Find what got slow",
		command: "warden perf record",
		body: "Record a trace before and after a change, then compare them with `warden perf diff --fail-on regress`. Simulator numbers are relative, not what a phone will show.",
		href: "sims/perf",
		proof: live("apps/cli/src/commands/perf.ts"),
	} satisfies Claim,
} as const;

export const DEVICE_CONTROL = VERIFY;

export const KEEP = {
	n: "05",
	name: "keep",
	title: "What it checked by hand",
	accent: "stays as a test.",
	lede: "`warden ui record start` watches the agent's commands. `record stop` writes them as a `*.e2e.ts` spec with the same selectors on the same driver, then runs it once to prove it passes.",
	sample: KEEP_SAMPLE,
	sampleLabel: "e2e/add-todo.e2e.ts",
	clip: {
		src: "/demos/record/spec",
		label: "warden ui record start drives a sign-in on a leased simulator, then record stop writes the spec.",
	},
	points: [
		"`test` and `expect` over `bun test`, with `{ app, device, screen }` fixtures.",
		"A failure leaves `failure.png`, `screen-at-failure.txt` and `trace.jsonl` beside the result.",
		"The same spec runs on iOS and Android.",
	],
	link: { to: "e2e/author-specs", text: "Write your first test" },
} as const;

export const PARALLEL = {
	n: "06",
	name: "run in parallel",
	title: "The whole suite,",
	accent: "on every simulator at once.",
	lede: "`warden e2e` leases N devices, installs your build on each and splits the specs across them. `warden affected` runs only the specs a diff can reach.",
	/** Salient's 37 offline specs on iPhone 17 simulators, Oct 2026 (PRODUCT.md, Evidence). */
	run: {
		specs: 37,
		devices: 5,
		parallel: "3m25s",
		parallelSeconds: 205,
		parallelPassed: "37/37",
		serial: "13m55s",
		serialSeconds: 835,
		serialPassed: "36/37",
		speedup: "4×",
	},
	/** How much faster than real time the race plays. */
	speed: 60,
	bar: "37 specs · measured times, played 60× faster",
	lanes: { device: "iPhone 17 #", serial: "one simulator" },
	label:
		"A race of 37 spec blocks. Five lanes, one per simulator, take the specs in turn and finish at 3 minutes 25 seconds. A single lane below runs them one after another and finishes at 13 minutes 55 seconds.",
	caption:
		"Measured: 37 offline specs of the Salient app on iPhone 17 simulators, Oct 2026. Five simulators: 3m25s, 37/37 (one on retry). One: 13m55s, 36/37. 4× less wall time.",
	points: [
		"`--count 5` for five devices; `--retry` and `--passes` for flakes.",
		"`warden affected --base main` follows the import graph from the diff.",
		"One GitHub Action runs the suite in CI.",
	],
	link: { to: "e2e/how-it-works", text: "How e2e works" },
} as const;

/** A competitor's cell: what its own site says, linked, or nothing found there ("not found on its site", never "doesn't"). */
export type ToolCell = { kind: "stated"; mark: "has" | "partial"; text: string; url: string } | { kind: "not-stated" };

/**
 * warden's cell: shipped (with its docs page and source) or missing (naming a gap the page lists).
 */
export type WardenCell =
	| { mark: "has" | "partial"; text: string; href: string; proof: LiveProof }
	| { mark: "missing"; text: string; gap: string };

/** What each mark in the comparison means, in words: the page's hidden text and the Markdown twin's. */
export const MARK_LABEL = {
	has: "stated",
	partial: "stated, with a limit",
	"not-stated": "not found on its site",
	missing: "missing",
} as const;

export type ToolId = "simlock" | "router" | "agentDevice" | "argent" | "e2e";

export type MatrixRow = { capability: string; cells: Record<ToolId, ToolCell>; warden: WardenCell };

const has = (text: string, url: string): ToolCell => ({ kind: "stated", mark: "has", text, url });
const partial = (text: string, url: string): ToolCell => ({ kind: "stated", mark: "partial", text, url });
const NS: ToolCell = { kind: "not-stated" };

const SIMLOCK = "https://incubator.callstack.com/simlock/";
const SIMLOCK_DOCS = "https://incubator.callstack.com/simlock/docs/introduction";
const ROUTER = "https://router.agent-device.dev/";
const ROUTER_QUICKSTART = "https://router.agent-device.dev/docs/quickstart";
const AGENT_DEVICE = "https://agent-device.dev/";
const AD_SESSIONS = "https://agent-device.dev/docs/sessions";
const AD_DEBUG = "https://agent-device.dev/docs/debugging-profiling";
const AD_REPLAY = "https://agent-device.dev/docs/replay-e2e";
const AD_PROXY = "https://agent-device.dev/docs/remote-proxy";
const ARGENT = "https://github.com/software-mansion/argent";
const ARGENT_CLOUD = "https://argent.swmansion.com/cloud/";
const E2E = "https://e2e.com/";
const E2E_MOBILE = "https://e2e.com/docs/mobile";

export const COMPARE = {
	n: "07",
	name: "compare",
	title: "One tool,",
	accent: "not five.",
	asOf: "21 Dec 2026",
	lede: "What each tool says it does, from its own site, on 21 Dec 2026. warden's gaps are in the same table.",
	tools: [
		{ id: "simlock", name: "simlock", site: SIMLOCK, domains: ["https://incubator.callstack.com/simlock/"] },
		{ id: "router", name: "DeviceRouter", site: ROUTER, domains: ["https://router.agent-device.dev/"] },
		{ id: "agentDevice", name: "agent-device", site: AGENT_DEVICE, domains: ["https://agent-device.dev/"] },
		{
			id: "argent",
			name: "argent",
			site: "https://argent.swmansion.com/",
			domains: ["https://argent.swmansion.com/", "https://github.com/software-mansion/argent"],
		},
		{ id: "e2e", name: "e2e", site: E2E, domains: ["https://e2e.com/"] },
	] satisfies readonly { id: ToolId; name: string; site: string; domains: readonly string[] }[],
	rows: [
		{
			capability: "One device per agent",
			cells: {
				simlock: has("lease per agent", SIMLOCK),
				router: has("capped cloud session", ROUTER_QUICKSTART),
				agentDevice: has("claims per daemon", AD_SESSIONS),
				argent: NS,
				e2e: has("one worker per device", E2E_MOBILE),
			},
			warden: { mark: "has", text: "`warden claim`", href: "sims/leases", proof: live("apps/cli/src/claim-flags.ts") },
		},
		{
			capability: "Queue when every device is busy",
			cells: {
				simlock: has("waits its turn", SIMLOCK),
				router: partial("waits up to 5 min", ROUTER_QUICKSTART),
				agentDevice: partial("`open --wait`, unordered", AD_SESSIONS),
				argent: NS,
				e2e: NS,
			},
			warden: {
				mark: "partial",
				text: "`--wait` at your `--max`, unordered",
				href: "sims/capacity",
				proof: live("packages/core/src/claim.ts"),
			},
		},
		{
			capability: "Ports and app builds per worktree",
			cells: { simlock: NS, router: NS, agentDevice: NS, argent: NS, e2e: NS },
			warden: {
				mark: "has",
				text: "`warden port claim`, builds by fingerprint",
				href: "sims/app-builds",
				proof: live("apps/cli/src/commands/port.ts"),
			},
		},
		{
			capability: "Agent drives the UI",
			cells: {
				simlock: NS,
				router: NS,
				agentDevice: has("`@e` refs", AGENT_DEVICE),
				argent: has("tap, swipe, type", ARGENT),
				e2e: has("built on agent-device", E2E_MOBILE),
			},
			warden: {
				mark: "has",
				text: "`warden ui`, `@e` refs",
				href: "sims/ui",
				proof: live("apps/cli/src/commands/ui.ts"),
			},
		},
		{
			capability: "Logs, network, React tree",
			cells: {
				simlock: NS,
				router: NS,
				agentDevice: has("logs, network, component tree", AD_DEBUG),
				argent: has("logs, network, React tree", ARGENT),
				e2e: NS,
			},
			warden: {
				mark: "has",
				text: "`ui logs`, `network log`, `tree`",
				href: "sims/debug",
				proof: live("apps/cli/src/mcp/tools.ts"),
			},
		},
		{
			capability: "Device conditions (network, GPS, clock)",
			cells: {
				simlock: NS,
				router: NS,
				agentDevice: NS,
				argent: NS,
				e2e: partial("simulators only; iOS offline unsupported", E2E_MOBILE),
			},
			warden: {
				mark: "has",
				text: "network, GPS, clock, Face ID, push",
				href: "sims/conditions",
				proof: live("skills/warden/references/ui.md"),
			},
		},
		{
			capability: "Save an exploration as a test",
			cells: {
				simlock: NS,
				router: NS,
				agentDevice: has("`.ad` scripts, Maestro export", AGENT_DEVICE),
				argent: has("record and replay", ARGENT),
				e2e: NS,
			},
			warden: {
				mark: "has",
				text: "`ui record` → `*.e2e.ts`",
				href: "e2e/author-specs",
				proof: live("apps/cli/src/commands/ui.ts"),
			},
		},
		{
			capability: "A suite across many devices at once",
			cells: {
				simlock: NS,
				router: NS,
				agentDevice: partial("runner is serial; parallel via sessions", AD_REPLAY),
				argent: NS,
				e2e: has("one worker per device", E2E_MOBILE),
			},
			warden: {
				mark: "has",
				text: "`warden e2e`, measured 4×",
				href: "e2e/how-it-works",
				proof: live("apps/cli/src/commands/e2e.ts"),
			},
		},
		{
			capability: "Only the specs a diff can reach",
			cells: { simlock: NS, router: NS, agentDevice: NS, argent: NS, e2e: NS },
			warden: {
				mark: "has",
				text: "`warden affected`",
				href: "e2e/affected",
				proof: live("apps/cli/src/commands/affected.ts"),
			},
		},
		{
			capability: "A device on another Mac you own",
			cells: {
				simlock: has("gateway and workers", SIMLOCK_DOCS),
				router: NS,
				agentDevice: has("`proxy` to a device host", AD_PROXY),
				argent: NS,
				e2e: NS,
			},
			warden: {
				mark: "has",
				text: "`claim --host`, `warden view`",
				href: "sims/hosts",
				proof: live("apps/cli/src/commands/host.ts"),
			},
		},
		{
			capability: "Route a claim to a free machine",
			cells: {
				simlock: has("gateway picks a worker", SIMLOCK_DOCS),
				router: has("lowest listed rate", ROUTER),
				agentDevice: NS,
				argent: NS,
				e2e: NS,
			},
			warden: {
				mark: "has",
				text: "`claim ios --host auto`",
				href: "sims/runners",
				proof: live("apps/cli/src/hosts/cloud.ts"),
			},
		},
		{
			capability: "Hosted cloud devices",
			cells: {
				simlock: NS,
				router: has("paid, waitlist", ROUTER_QUICKSTART),
				agentDevice: has("paid Early Access", AGENT_DEVICE),
				argent: has("from $299 a month", ARGENT_CLOUD),
				e2e: has("hosted providers", E2E_MOBILE),
			},
			warden: {
				mark: "partial",
				text: "`claim android --remote`, no `warden ui` yet; iOS on a Warden Mac",
				href: "sims/remote",
				proof: live("apps/cli/src/remote/claim.ts"),
			},
		},
		{
			capability: "CI reports",
			cells: {
				simlock: NS,
				router: NS,
				agentDevice: has("JUnit XML", AD_REPLAY),
				argent: NS,
				e2e: has("JSON, JUnit, PR comment", E2E),
			},
			warden: {
				mark: "partial",
				text: "`--report` JSON; no JUnit flag",
				href: "e2e/ci",
				proof: live("apps/cli/src/commands/e2e.ts"),
			},
		},
		{
			capability: "Ways in",
			cells: {
				simlock: has("CLI, MCP, HTTP API, typed client", SIMLOCK),
				router: has("CLI, HTTP API", ROUTER),
				agentDevice: has("CLI, MCP, typed Node client", AGENT_DEVICE),
				argent: has("MCP, CLI", ARGENT),
				e2e: has("CLI, MCP", E2E),
			},
			warden: {
				mark: "partial",
				text: "CLI with `--json`; MCP drives and debugs a device",
				href: "reference/cli",
				proof: live("apps/cli/src/mcp/tools.ts"),
			},
		},
		{
			capability: "Platforms beyond iOS and Android",
			cells: {
				simlock: NS,
				router: NS,
				agentDevice: has("tvOS, macOS, HarmonyOS…", AGENT_DEVICE),
				argent: has("web, macOS, TV", ARGENT),
				e2e: has("web, via Playwright", E2E),
			},
			warden: { mark: "missing", text: "iOS and Android only", gap: "platforms" },
		},
	] satisfies readonly MatrixRow[],
	gapsTitle: "Where warden falls short",
	gaps: [
		{ id: "api", text: "No HTTP API or Node lease client." },
		{
			id: "remote-ui",
			text: "`warden ui`, `warden e2e` and `warden dev` don't drive a hosted device yet. On a Warden Mac, all three do.",
		},
		{ id: "host-conditions", text: "`warden ui` conditions and devtools don't reach a host's device." },
		{ id: "agentic", text: "No natural-language test steps or goal-driven exploration." },
		{ id: "visual", text: "No visual regression." },
		{ id: "ci", text: "No JUnit flag or pull request comment." },
		{ id: "platforms", text: "iOS and Android only." },
		{
			id: "expo",
			text: "`warden e2e` builds and picks specs for a native app, but a live run on a native app is not validated yet.",
		},
		{ id: "mcp", text: "MCP drives, debugs and claims a device; suites, ports and hosts are CLI only." },
		{
			id: "iphone",
			text: "A physical iPhone needs your Apple team: `warden e2e --physical` signs the app and the test runner with it.",
		},
		{ id: "perf", text: "Performance numbers on simulators are relative." },
	],
	bench: {
		title: "Same 8 tests, same build, one fresh simulator each",
		caption: "EAS `macos-large`, 25 Oct 2026. Warm suite, median of four runs, each tool at its version that day.",
		source: "apps/docs/content/docs/e2e/bench/data/ios-2026-10-25.json",
		bars: [
			{ tool: "warden", key: "warden", seconds: 86.3, note: "warden 0.3.1" },
			{
				tool: "agent-device",
				key: "agent-device",
				seconds: 91.6,
				note: "agent-device 0.21.31 · failed 1 of 40 test runs",
			},
			{
				tool: "e2e",
				key: "tester-army",
				seconds: 132.5,
				note: "e2e 0.20.0 + @e2e-dev/mobile 0.12.0 (tester.army in the bench docs)",
			},
			{ tool: "argent", key: "argent", seconds: 134.3, note: "argent 0.30.1" },
		],
		losses:
			"Where warden lost: its specs were the longest (379 lines against 158–307), and it used more simulator CPU than argent (74.3% against 44.5%). One `fill` takes it 3.4 s.",
		link: { to: "e2e/bench/comparison", text: "Full benchmark" },
	},
	footnote:
		"Detox or Maestro? [Detox](https://wix.github.io/Detox/) is a gray-box framework that synchronises with the app from inside a test build. [Maestro](https://docs.maestro.dev/) runs YAML flows from its own CLI. A warden spec is TypeScript that drives the installed app from outside, through the accessibility tree, with no test library in the app.",
	issue: { text: "Out of date? Open an issue", url: "https://github.com/delacournz/warden/issues" },
} as const;

export const REACH = {
	n: "08",
	name: "its own reach",
	title: "Advisory, not a sandbox.",
	accent: "It guards its own reach.",
	lede: "warden can't stop a raw `simctl` or `adb` call. What it does itself, it checks first.",
	rows: [
		{
			title: "Read-only unless adopted",
			command: "--adopt",
			body: "A device warden didn't create or lease is never handed out, shut down, erased or installed on. `--adopt` opts one in.",
			href: "sims/leases",
			proof: live("packages/core/src/allocate.ts"),
		},
		{
			title: "Every call checks the lease",
			command: "warden check",
			body: "`warden ui` refuses a device the caller's lease doesn't name, and heartbeats the one it does. `warden check` exits 2 for a foreign device.",
			href: "sims/ui",
			proof: live("apps/cli/src/commands/check.ts"),
		},
		{
			title: "Leasing runs no daemon",
			command: "~/.warden/warden.db",
			body: "Leases are rows in one sqlite file on the Mac, so there is nothing to start and nothing left running.",
			href: "sims/leases",
			proof: live("packages/core/src/store.ts"),
		},
		{
			title: "Leaves nothing behind",
			command: "SessionEnd",
			body: "Conditions are undone on release, idle devices shut down, and the Claude Code and Codex hook frees what a session held.",
			href: "getting-started/agent-setup",
			proof: live("apps/cli/src/hooks/claude-pretool.ts"),
		},
	] satisfies readonly Claim[],
} as const;

export const FIRST_PROMPT = {
	title: "Your first React Native E2E test, from one prompt.",
	lede: "Paste this into Claude Code, Codex, Cursor or any agent in your app's directory. The warden skill tells it the rest.",
	prompt: `Install warden (npm i -g @delacour/warden && warden install) and set this Expo app up with warden init.
Run the app from this worktree with warden dev, then drive it with warden ui and check the home screen renders.
Save what you checked as an e2e spec under e2e/, run it with warden e2e, and release the simulator when you're done.`,
} as const;

export const FAQ = {
	title: "Questions.",
	lede: "Short answers. The docs have the long ones.",
	items: [
		{
			q: "What is warden?",
			a: "One open-source CLI that leases iOS simulators, Android emulators and phones to coding agents, drives the app on them, and runs e2e specs across many of them at once. Devices, Metro ports and app builds are leased per worktree, so agents in parallel never collide.",
		},
		{
			q: "How do I write end-to-end tests for a React Native app?",
			a: "An E2E test in warden is a TypeScript `*.e2e.ts` spec written with `@delacour/warden-e2e`: `test` and `expect` over `bun test`. Mark the views a flow touches with `testID` and `accessible`, find them with `screen.getByTestId(...)`, and assert on what is on screen. `warden init` scaffolds the first spec; `warden e2e` leases simulators, installs your build and runs the specs on all of them at once.",
			proof: live("apps/cli/src/commands/init.ts"),
		},
		{
			q: "Does warden work with Expo?",
			a: "Yes, Expo is the main target. `warden init` sets an Expo app up, `warden dev` runs its dev client per worktree, and `warden e2e` installs a build cached by the app's Expo fingerprint and runs your specs on leased iOS simulators or Android emulators. A bare React Native app works with `warden dev` and `warden ui`. For a native app, `warden app install` and `warden ui` work, and `warden e2e` builds and picks its specs; a live run on a native app is not validated yet.",
			proof: live("apps/cli/src/commands/e2e.ts"),
		},
		{
			q: "Can an AI coding agent write and run my E2E tests?",
			a: "Yes, that is what warden is for. `warden install` adds the warden skill to Claude Code, Codex, Cursor and other agents. The agent claims its own simulator and drives your app with `warden ui`; `warden ui record start` and `record stop` turn the session into a `*.e2e.ts` spec and run it once. `warden e2e` then runs the spec on every device.",
			proof: live("apps/cli/src/commands/ui.ts"),
		},
		{
			q: "How do I let Claude Code control an iOS simulator or Android emulator?",
			a: "Run `npm i -g @delacour/warden && warden install`. The agent then claims its own simulator or emulator and drives the app from the shell: `warden ui snapshot -i` reads the screen as elements with refs, `press`, `fill`, `scroll` and `wait` act and verify. For MCP, `claude mcp add warden -- warden mcp` serves the same verbs as `ui_snapshot`, `ui_press`, `ui_fill`, `ui_scroll` and `ui_wait`. The same works in Codex, Cursor and other agents.",
			proof: live("apps/cli/src/mcp/ui-tools.ts"),
		},
		{
			q: "Can my agent use a simulator on another Mac?",
			a: "Yes. Add a Mac you own with `warden host add` and claim on it with `warden claim ios --host <name>`. `warden ui`, `warden dev`, `warden e2e <suite> --host <name>` and `warden view` then work on that device over ssh, with no warden account. `warden ui` conditions and devtools are still local. Your organization's runners (`warden host enroll`) and Warden Macs, hosted ones billed by the minute, are claimed with `--host auto` after `warden login`.",
			proof: live("apps/cli/src/commands/host.ts"),
		},
		{
			q: "Can an agent still touch a device it didn't lease?",
			a: "Yes, if it calls `simctl` or `adb` itself: warden is advisory, and the skill tells agents to use only the devices a lease hands them. What warden enforces is its own reach: `warden ui` refuses a device leased to someone else, and warden only shuts down, erases or deletes devices it created.",
			proof: live("apps/cli/src/device-lease.ts"),
		},
		{
			q: "An agent crashed mid-run. Is its simulator stuck?",
			a: "No. Every lease has a TTL (30 min, 5 min for a bare agent `warden claim`) and lives only while it is renewed. `warden run`, `dev`, `batch` and `e2e` heartbeat every 30 s and release when they exit, so a killed wrapper frees its device within about 90 s; one that vanishes holds the device until the TTL runs out.",
			proof: live("packages/core/src/liveness.ts"),
		},
		{
			q: "What if every device is busy?",
			a: "warden boots or creates another. With a `--max` set, or on a shared runner at its device cap, the claim waits for one to free up instead, up to `--wait` (30 min by default); `--no-wait` fails at once. You can also claim on another Mac you own with `--host <name>`.",
			proof: live("packages/core/src/claim.ts"),
		},
		{
			q: "Does it work on Android and real phones?",
			a: "Yes. Android emulators are leased like simulators, and `warden ui` and specs drive them. Plugged-in Android phones and iPhones are opt-in with `--physical`; device conditions and biometrics are simulator and emulator only. iOS needs macOS with Xcode.",
			proof: live("skills/warden/references/physical.md"),
		},
		{
			q: "Which agents does it support?",
			a: "Any agent the skills CLI installs into gets the warden skill: Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI, OpenCode, Windsurf, Zed and more. Claude Code and Codex also get the SessionEnd cleanup hook.",
		},
		{
			q: "Is there an MCP server?",
			a: "Yes. `warden mcp` serves the device verbs (`ui_open`, `ui_snapshot`, `ui_press`, `ui_fill`, `ui_scroll`, `ui_wait`, `ui_find`, `ui_close`), which claim a device when you hold none and release it on close, and a `warden dev` session's Metro output, console, exceptions, network, eval, logpoints and profiles, over stdio. Specs, suites, ports and hosts stay on the CLI.",
			proof: live("apps/cli/src/mcp/tools.ts"),
		},
		{
			q: "What does my app need?",
			a: "Builds, the dev client and Metro target Expo and React Native. `warden ui` and specs drive any installed app by bundle id, finding elements by testID, label, text or role.",
		},
		{
			q: "How much does it cost?",
			a: "Nothing for the CLI: warden is MIT-licensed and runs on Macs and CI runners you own, with no account. Hosted devices and Warden Macs from warden cloud are the exception: `warden login`, then they bill from prepaid credit. [Pricing](/pricing) has the rates and plans.",
		},
	] satisfies readonly Faq[],
} as const;

export const CLOSING = { title: "Give every agent", accent: "a device of its own." } as const;

/** Every section the page renders from this file, in page order, for the tests. */
export const LANDING = {
	HERO,
	LEASE_FLOW,
	ANYWHERE,
	LOGOS,
	WORKS_WITH,
	CLAIM,
	DRIVE,
	VERIFY,
	KEEP,
	PARALLEL,
	COMPARE,
	REACH,
	FIRST_PROMPT,
	FAQ,
	CLOSING,
} as const;
