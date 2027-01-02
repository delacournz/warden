import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { plainText } from "@/components/rich-text";
import {
	ANYWHERE,
	type Claim,
	type Clip,
	COMPARE,
	DRIVE,
	type Faq,
	HERO,
	LANDING,
	LEASE_FLOW,
	PARALLEL,
	type RemoteClaim,
	type WardenCell,
} from "./landing.data";
import { driveFinal, flowFinal, hostFinal, raceAt } from "./landing.scripts";

/**
 * The landing is a list of claims about the CLI, and the CLI moves without reading it. These tests hold the copy to
 * the code: each command and flag it names is in the warden skill (which `skill-coverage.test.ts` holds to the real
 * CLI), each number to the constant it quotes, each source and link to a file that exists.
 *
 * The copy is read as three corpora, so one rule never has to bend for another:
 * - **live**: everything warden claims today, scanned for commands, flags and never-say words;
 * - **matrix**: what other tools say about themselves, allowed to name them and their flags.
 */

const REPO = join(import.meta.dirname, "..", "..", "..", "..");
const DOCS = join(REPO, "apps", "docs");

function filesUnder(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesUnder(path) : [path];
	});
}

const SKILL = filesUnder(join(REPO, "skills", "warden"))
	.map((file) => readFileSync(file, "utf-8"))
	.join("\n");

const read = (path: string) => readFileSync(join(REPO, path), "utf-8");

/** The source of every landing component. */
const landingComponents = () =>
	readdirSync(join(REPO, "apps/docs/src/components/landing"))
		.filter((file) => file.endsWith(".tsx"))
		.map((file) => read(`apps/docs/src/components/landing/${file}`));

const page = (href: string) =>
	[`${href}.mdx`, `${href}/index.mdx`].some((file) => existsSync(join(DOCS, "content", "docs", file)));

const WARDEN_CELLS: readonly WardenCell[] = COMPARE.rows.map((row) => row.warden);
const LIVE_CELLS = WARDEN_CELLS.filter(
	(cell): cell is Exclude<WardenCell, { mark: "missing" }> => cell.mark !== "missing"
);
const REMOTE: readonly RemoteClaim[] = ANYWHERE.remote;

/** Every section but the comparison: what warden says about itself today. */
const { COMPARE: _matrix, ...REST } = LANDING;
const LIVE_JSON = JSON.stringify({
	...REST,
	COMPARE: {
		title: COMPARE.title,
		accent: COMPARE.accent,
		lede: COMPARE.lede,
		warden: LIVE_CELLS,
	},
});
const LIVE = plainText(LIVE_JSON);
const MATRIX_TEXT = plainText(JSON.stringify(COMPARE));

/**
 * The live text the copy sets as code, where a `warden <word>` is a command and not prose ("warden hands each one…"):
 * backtick spans, command chips, samples, the explainers' typed lines and the first prompt.
 */
const CODE = [
	...[...LIVE_JSON.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string),
	...[...LIVE_JSON.matchAll(/"command":"([^"]+)"/g)].map((m) => m[1] as string),
	...LEASE_FLOW.agents.map((agent) => agent.command),
	LEASE_FLOW.hostCommand,
	LEASE_FLOW.releaseCommand,
	DRIVE.sample,
	DRIVE.mcp,
	LANDING.KEEP.sample,
	...ANYWHERE.lines,
	LANDING.FIRST_PROMPT.prompt,
].join("\n");

/** Every `warden <command>` the text names, command word only (`warden ui press` → `ui`). */
function commands(text: string): string[] {
	return [...new Set([...text.matchAll(/\bwarden ([a-z][a-z0-9-]*)/g)].map((m) => m[1] as string))];
}

/** Every long flag the text names. npm's own flags are short, so every `--flag` here is warden's. */
function flags(text: string): string[] {
	return [...new Set([...text.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((m) => m[0]))];
}

const ROWS: readonly Claim[] = [...LANDING.CLAIM.rows, LANDING.VERIFY.perf, ...LANDING.REACH.rows];
const CLIPS: readonly Clip[] = LANDING.VERIFY.clips;
const FAQS: readonly Faq[] = LANDING.FAQ.items;

describe("the live claims", () => {
	test("the code scan sees the commands and flags (a scan that finds nothing passes everything)", () => {
		expect(commands(CODE)).toEqual(
			expect.arrayContaining(["claim", "ui", "e2e", "dev", "golden", "affected", "host", "view"])
		);
		expect(flags(CODE)).toEqual(
			expect.arrayContaining(["--physical", "--adopt", "--json", "--host", "--release", "--remote"])
		);
		expect(commands(CODE)).toEqual(expect.arrayContaining(["login"]));
	});

	test("every warden command it names is in the warden skill", () => {
		const missing = commands(CODE).filter((command) => !SKILL.includes(`warden ${command}`));
		expect(missing).toEqual([]);
	});

	test("every flag it names is in the warden skill", () => {
		const missing = flags(CODE).filter((flag) => !SKILL.includes(flag));
		expect(missing).toEqual([]);
	});

	test("every live proof is a file in the repo", () => {
		const sources = [
			...ROWS.map((row) => row.proof),
			...CLIPS.map((clip) => clip.proof),
			...HERO.stack.map((job) => job.proof),
			...FAQS.flatMap((faq) => (faq.proof ? [faq.proof] : [])),
			...LIVE_CELLS.map((cell) => cell.proof),
			...REMOTE.map((claim) => claim.proof),
		].map((proof) => proof.source);
		expect(sources.length).toBeGreaterThan(20);
		expect(sources.filter((source) => !existsSync(join(REPO, source)))).toEqual([]);
	});

	test("every docs link goes to a page that exists", () => {
		const hrefs = [
			...ROWS.map((row) => row.href),
			...CLIPS.map((clip) => clip.href),
			...HERO.stack.map((job) => job.href),
			...LIVE_CELLS.map((cell) => cell.href),
			...REMOTE.map((claim) => claim.href),
			...[ANYWHERE, LANDING.CLAIM, DRIVE, LANDING.KEEP, PARALLEL, COMPARE.bench].map((section) => section.link.to),
			HERO.primary.to,
		];
		expect(hrefs.filter((href) => !page(href))).toEqual([]);
	});

	test("every recorded clip has its mp4 and poster in public/", () => {
		const srcs = [...CLIPS.map((clip) => clip.src), DRIVE.clip.src, LANDING.KEEP.clip.src];
		const missing = srcs
			.flatMap((src) => [`${src}.mp4`, `${src}.jpg`])
			.filter((file) => !existsSync(join(DOCS, "public", file)));
		expect(missing).toEqual([]);
	});

	test("clip ids are unique (they key the tabs)", () => {
		const ids = CLIPS.map((clip) => clip.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	test("every agent mark is a file in public/agents", () => {
		const missing = LANDING.WORKS_WITH.agents.filter(
			(agent) => !existsSync(join(DOCS, "public", "agents", `${agent.mark}.svg`))
		);
		expect(missing).toEqual([]);
	});

	test("the MCP sample names real MCP tools", () => {
		const tools = read("apps/cli/src/mcp/tools.ts");
		const named = [...DRIVE.mcp.matchAll(/^([a-z]+_[a-z_]+)\s/gm)].map((m) => m[1] as string);
		expect(named.length).toBeGreaterThan(3);
		expect(named.filter((name) => !tools.includes(`name: "${name}"`))).toEqual([]);
	});
});

describe("the hero's stack strip", () => {
	test("four jobs, each a command the skill teaches", () => {
		expect(HERO.stack).toHaveLength(4);
		const missing = HERO.stack.filter((job) => !SKILL.includes(job.command));
		expect(missing).toEqual([]);
	});

	test("its third job is live: remote devices over --host", () => {
		expect(HERO.stack[2]?.command).toBe("--host");
		expect(page("sims/hosts")).toBe(true);
	});
});

describe("the remote claims", () => {
	test("there are three, each naming its full command", () => {
		expect(REMOTE.map((claim) => claim.command).sort()).toEqual([
			"warden claim android --remote",
			"warden claim ios --host auto",
			"warden host enroll",
		]);
		const unnamed = REMOTE.filter((claim) => !plainText(claim.text).includes(claim.command));
		expect(unnamed).toEqual([]);
	});

	test("each full command is in the skill and in the docs page it links", () => {
		for (const claim of REMOTE) {
			expect(SKILL).toContain(claim.command.replace(/^warden /, ""));
			const doc = join(DOCS, "content", "docs", `${claim.href}.mdx`);
			expect(readFileSync(doc, "utf-8")).toContain(claim.command);
		}
	});

	test("each says which path needs warden login, and the ssh host path says it needs none", () => {
		const login = REMOTE.filter((claim) => /warden login/.test(plainText(claim.text)));
		expect(login.map((claim) => claim.command)).toEqual([
			"warden claim ios --host auto",
			"warden claim android --remote",
		]);
		expect(ANYWHERE.caption).toMatch(/ssh host needs no warden account/);
	});

	test("the hero's 'no account' line is scoped to your own Macs, and the cost answer names the paid path", () => {
		expect(HERO.stackNote).toMatch(/no account for your own Macs/i);
		const cost = FAQS.find((faq) => faq.q === "How much does it cost?");
		expect(cost?.a).toMatch(/warden cloud/);
		expect(cost?.a).toMatch(/warden login/);
		expect(cost?.a).toMatch(/credit/);
	});

	test("it never calls a host's e2e, screenshots or logs unshipped, and names what a host still lacks", () => {
		const everything = JSON.stringify([ANYWHERE, FAQS, COMPARE.gaps]);
		expect(everything).not.toMatch(/runs on this Mac only|Not on a host yet: `warden e2e`/);
		expect(ANYWHERE.limits).toMatch(/conditions/);
		expect(ANYWHERE.limits).toMatch(/devtools/);
		expect(ANYWHERE.limits).not.toMatch(/screenshot|e2e/);
	});
});

describe("the explainers", () => {
	test("the lease flow is three agents: two Claude Code sessions and one Codex, each with --max 2", () => {
		expect(LEASE_FLOW.agents.map((agent) => agent.agent)).toEqual(["claude code", "codex", "claude code"]);
		expect(LEASE_FLOW.local.devices).toHaveLength(2);
		for (const agent of LEASE_FLOW.agents) expect(agent.command).toContain("--max 2");
	});

	test("on one Mac, both simulators are leased and the third claim takes Codex's simulator after it releases", () => {
		const still = flowFinal(false);
		const last = LEASE_FLOW.agents.length - 1;
		expect(still.devices.filter((device) => device.machine === "local" && device.state !== "free")).toHaveLength(2);
		expect(still.chips[1]?.command).toBe(LEASE_FLOW.releaseCommand);
		expect(still.chips[last]?.result).toMatch(/leased/);
		expect(still.devices.find((device) => device.id === "d1")?.holder).toBe(last);
		expect(still.rows.map((row) => row.state)).toContain("released");
	});

	test("with a host, the third claim goes to it over --host", () => {
		const still = flowFinal(true);
		const last = LEASE_FLOW.agents.length - 1;
		expect(still.chips[last]?.command).toBe(LEASE_FLOW.hostCommand);
		expect(still.devices.find((device) => device.id === "h0")?.state).toBe("leased");
	});

	test("the drive loop's final frame shows every sample line and the added todo", () => {
		const still = driveFinal();
		expect(still.lines).toHaveLength(DRIVE.sample.split("\n").length);
		expect(still.todos).toContain("Write e2e specs");
		expect(still.refs).toBe(true);
	});

	test("the host link's final frame shows the whole session and the viewer", () => {
		const still = hostFinal();
		expect(still.lines).toEqual([...ANYWHERE.lines]);
		expect(still.viewer).toEqual([...ANYWHERE.viewer]);
	});

	test("the race ends at the measured times", () => {
		const end = raceAt(PARALLEL.run.serialSeconds);
		expect(end.lanes.reduce((sum, n) => sum + n, 0)).toBe(PARALLEL.run.specs);
		expect(end.serial).toBe(PARALLEL.run.specs);
		expect(end.parallelClock).toBe(PARALLEL.run.parallel);
		expect(end.serialClock).toBe(PARALLEL.run.serial);
		const half = raceAt(PARALLEL.run.parallelSeconds);
		expect(half.lanes.reduce((sum, n) => sum + n, 0)).toBe(PARALLEL.run.specs);
		expect(half.serial).toBeLessThan(PARALLEL.run.specs);
	});
});

/** A number the copy quotes, the file that sets it and how it is written there. */
const NUMBERS: readonly { copy: string; source: string; code: RegExp }[] = [
	{ copy: "30 min", source: "packages/core/src/config.defaults.ts", code: /DEFAULT_TTL_MS = 30 \* 60_000/ },
	{
		copy: "5 min for a bare agent",
		source: "packages/core/src/config.defaults.ts",
		code: /BARE_CLAIM_AGENT_TTL_MS = 5 \* 60_000/,
	},
	{
		copy: "heartbeat every 30 s",
		source: "packages/core/src/config.defaults.ts",
		code: /HEARTBEAT_INTERVAL_MS = 30_000/,
	},
	{ copy: "within about 90 s", source: "packages/core/src/liveness.ts", code: /LOST_HEARTBEATS = 3\b/ },
	{ copy: "--wait 30m", source: "apps/cli/src/claim-flags.ts", code: /DEFAULT_WAIT = "30m"/ },
	{
		copy: "3.7 s plus an 11.9 s boot, against 146–239 s",
		source: "packages/core/src/golden/golden.ts",
		code: /146–239 s vs clone 3\.7 s \+ boot 11\.9 s/,
	},
	{ copy: "3m25s", source: "apps/docs/PRODUCT.md", code: /in 3m25s wall time, 37\/37 passing \(one on retry\)/ },
	{ copy: "13m55s", source: "apps/docs/PRODUCT.md", code: /Serial baseline on one simulator: 13m55s, 36\/37/ },
	{ copy: "4×", source: "apps/docs/PRODUCT.md", code: /say "4×"/ },
];

describe("the numbers it quotes", () => {
	for (const { copy, source, code } of NUMBERS) {
		test(`"${copy}" is in the copy and matches ${source}`, () => {
			expect(LIVE).toContain(copy);
			expect(read(source)).toMatch(code);
		});
	}

	test("the run's numbers agree with each other", () => {
		const { run } = PARALLEL;
		expect<number>(run.parallelSeconds).toBe(3 * 60 + 25);
		expect<number>(run.serialSeconds).toBe(13 * 60 + 55);
		expect(Math.floor((run.serialSeconds / run.parallelSeconds) * 10) / 10).toBe(4.0);
	});
});

type BenchFramework = {
	framework: string;
	version: string;
	suite: { median: number };
	passRate: number;
	resources: { sim: { cpuAvgPct: number } };
	footprint: { loc: number };
};
const BENCH_JSON = JSON.parse(read(COMPARE.bench.source)) as {
	date: string;
	host: { warden: string };
	frameworks: BenchFramework[];
	tests: unknown[];
	options: { runs: number };
};
const framework = (key: string): BenchFramework => {
	const found = BENCH_JSON.frameworks.find((f) => f.framework === key);
	if (!found) throw new Error(`no ${key} in the bench`);
	return found;
};

describe("the comparison", () => {
	test("names five other tools, each with its own site", () => {
		expect(COMPARE.tools.map((tool) => tool.name)).toEqual([
			"simlock",
			"DeviceRouter",
			"agent-device",
			"argent",
			"e2e",
		]);
	});

	test("every stated cell links to that tool's own site", () => {
		const offsite = COMPARE.rows.flatMap((row) =>
			COMPARE.tools.flatMap((tool) => {
				const cell = row.cells[tool.id];
				if (cell.kind === "not-stated") return [];
				return tool.domains.some((domain) => cell.url.startsWith(domain)) ? [] : [`${row.capability}: ${tool.name}`];
			})
		);
		expect(offsite).toEqual([]);
	});

	test("a cell with no source says 'not stated', never that the tool lacks it", () => {
		expect(MATRIX_TEXT).not.toMatch(/\bdoesn't\b|\bcan't\b|\blacks\b|\bno support\b/i);
	});

	test("every warden 'missing' names a gap the page lists", () => {
		const ids = new Set<string>(COMPARE.gaps.map((gap) => gap.id));
		const orphans = WARDEN_CELLS.filter((cell) => cell.mark === "missing" && !ids.has(cell.gap));
		expect(orphans).toEqual([]);
		expect(WARDEN_CELLS.some((cell) => cell.mark === "missing")).toBe(true);
	});

	test("the table ticks the routing and hosted rows with a docs link and a source file", () => {
		const cells = WARDEN_CELLS.filter((cell) => /host auto|remote/.test(cell.text));
		expect(cells.map((cell) => cell.text)).toEqual([
			"`claim ios --host auto`",
			"`claim android --remote`, no `warden ui` yet; iOS on a Warden Mac",
		]);
		expect(cells.every((cell) => cell.mark !== "missing" && cell.href.length > 0)).toBe(true);
		expect(read("apps/docs/src/components/landing/compare.tsx")).not.toMatch(/kind="coming"|"coming"/);
	});

	test("the page has no coming tag anywhere, and no gap that calls a shipped thing unshipped", () => {
		const sources = [read("apps/docs/src/routes/index.tsx"), ...landingComponents()];
		expect(sources.filter((source) => /ComingTag|>\s*coming\s*</.test(source))).toEqual([]);
		expect(COMPARE.gaps.filter((gap) => /coming|not shipped|this Mac only/i.test(gap.text))).toEqual([]);
	});

	test("it is dated", () => {
		expect(COMPARE.lede).toContain(COMPARE.asOf);
	});

	test("the bench bars are the bench file's medians", () => {
		for (const bar of COMPARE.bench.bars) {
			const f = framework(bar.key);
			expect<number>(bar.seconds).toBe(Math.round(f.suite.median / 100) / 10);
		}
		expect(COMPARE.bench.bars.map((bar) => bar.seconds)).toEqual(
			[...COMPARE.bench.bars.map((bar) => bar.seconds)].sort((a, b) => a - b)
		);
	});

	test("the bench's e2e bar is e2e.com's runner, labelled with its versions", () => {
		const bar = COMPARE.bench.bars.find((b) => b.key === "tester-army");
		expect(bar?.tool).toBe("e2e");
		expect(bar?.note).toContain(framework("tester-army").version);
		const pkg = JSON.parse(read("packages/e2e-bench/package.json")) as {
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
		};
		const mobile = pkg.dependencies?.["@e2e-dev/mobile"] ?? pkg.devDependencies?.["@e2e-dev/mobile"];
		expect(mobile).toBeDefined();
		expect(bar?.note).toContain(`@e2e-dev/mobile ${mobile}`);
	});

	test("a failing run is said, not hidden", () => {
		for (const bar of COMPARE.bench.bars) {
			const f = framework(bar.key);
			if (f.passRate < 1) {
				const runs = BENCH_JSON.tests.length * BENCH_JSON.options.runs;
				const failed = Math.round((1 - f.passRate) * runs);
				expect(bar.note).toContain(`failed ${failed} of ${runs} test runs`);
			}
		}
	});

	test("the ratios never show without warden's losses, and the losses are the file's", () => {
		const warden = framework("warden");
		const others = BENCH_JSON.frameworks.filter((f) => f.framework !== "warden");
		const lower = Math.min(...others.map((f) => f.footprint.loc));
		const upper = Math.max(...others.map((f) => f.footprint.loc));
		const leanest = others.reduce((a, b) => (a.resources.sim.cpuAvgPct < b.resources.sim.cpuAvgPct ? a : b));
		expect(warden.footprint.loc).toBeGreaterThan(upper);
		expect(COMPARE.bench.losses).toContain(`${warden.footprint.loc} lines against ${lower}–${upper}`);
		expect(COMPARE.bench.losses).toContain(
			`${warden.resources.sim.cpuAvgPct}% against ${leanest.resources.sim.cpuAvgPct}%`
		);
		expect(COMPARE.bench.losses).toContain(leanest.framework);
	});

	test("the Detox and Maestro note is factual, linked, with no figures or put-downs", () => {
		const note = COMPARE.footnote;
		expect(note).toMatch(/\[Detox\]\(https:\/\/wix\.github\.io\/Detox\//);
		expect(note).toMatch(/\[Maestro\]\(https:\/\/[a-z.]*maestro\.dev\//);
		expect(plainText(note)).not.toMatch(/\d+\s?(x|×|%|s\b|ms)|faster|slower|better|worse|best|worst/i);
	});
});

describe("what it ranks for", () => {
	test("the lede names React Native or Expo and E2E tests", () => {
		expect(HERO.lede).toMatch(/^An AI agent toolkit/);
		expect(HERO.lede).toMatch(/React Native/);
		expect(HERO.lede).toMatch(/Expo/);
		expect(HERO.lede).toMatch(/E2E tests/);
	});

	test("a section title names React Native E2E tests", () => {
		expect(LANDING.FIRST_PROMPT.title).toMatch(/React Native E2E test/);
	});

	test("the FAQ answers the questions people search", () => {
		const questions = FAQS.map((faq) => faq.q);
		expect(questions).toEqual(
			expect.arrayContaining([
				"How do I write end-to-end tests for a React Native app?",
				"Does warden work with Expo?",
				"Can an AI coding agent write and run my E2E tests?",
				"How do I let Claude Code control an iOS simulator or Android emulator?",
				"Can my agent use a simulator on another Mac?",
			])
		);
	});
});

describe("what it never says", () => {
	test("names other tools only in the comparison", () => {
		expect(LIVE).not.toMatch(
			/simlock|callstack|DeviceRouter|agent-device|argent|e2e\.com|tester\.?army|Detox|Maestro/i
		);
		expect(MATRIX_TEXT).toMatch(/simlock/);
	});

	test("says native e2e as the native-apps page does: builds and spec selection work, a live run is not yet validated", () => {
		const page = read("apps/docs/content/docs/sims/native-apps.mdx");
		expect(page).toContain("a live spec run on a native app is not yet validated");
		expect(plainText(JSON.stringify(LANDING))).not.toMatch(/`?warden e2e`? is Expo-only/);
		expect(plainText(JSON.stringify(LANDING))).toMatch(/live run on a native app is not validated yet/);
	});

	test("says MCP drives and can claim a device, as ui-tools.ts does; never that it is for debugging only", () => {
		const tools = read("apps/cli/src/mcp/ui-tools.ts");
		expect(tools).toContain("claim a device when you hold none");
		const copy = plainText(JSON.stringify(LANDING));
		expect(copy).not.toMatch(
			/MCP covers debugging|MCP for debugging|Yes, for debugging|claiming devices and running specs stay on the CLI/i
		);
		expect(copy).toMatch(/ui_press/);
	});

	test("never says warden installs no app on an iPhone: `app install`, `dev --physical` and `e2e --physical` do, signed", () => {
		expect(read("apps/cli/src/commands/app-install.ts")).toContain("physical");
		const copy = plainText(JSON.stringify(LANDING));
		expect(copy).not.toMatch(/installs no app/);
		expect(read("apps/cli/src/commands/app.ts")).toContain('PHYSICAL_APP_KIND: BuildKind = "release"');
		expect(copy).toMatch(/warden e2e --physical signs the app/);
	});

	test("never says warden listens on the network, sandboxes agents or keeps a pool", () => {
		expect(LIVE).not.toMatch(/HTTP API|web console|gateway|fleet|sandboxes your|warm pool/i);
	});

	test("says warden cloud only for the hosted path, and never the relay", () => {
		expect(LIVE).not.toMatch(/\brelay\b/i);
		expect(plainText(JSON.stringify(REMOTE))).toMatch(/warden cloud/);
	});

	test("shares no line with the page it was once too close to", () => {
		expect(LIVE).not.toMatch(/look after themselves|for agents that don't wait|only touches|stays yours/i);
	});
});

describe("explainer motion", () => {
	const css = read("apps/docs/src/styles/app.css");
	const components = landingComponents();

	test("entrances use landing-enter, which a paused or reduced explainer drops instead of freezing on its invisible first frame", () => {
		for (const source of components) expect(source).not.toMatch(/animate-\[landing-in/);
		expect(css).toMatch(/\.explainer\[data-paused\] \.landing-enter \{\s*animation: none;/);
		expect(css).toMatch(/prefers-reduced-motion: reduce\) \{\s*\.explainer \* \{\s*animation: none !important;/);
	});
});
