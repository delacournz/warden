import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Drift guard for the release pipeline's workflow files: which branch or tag each one reacts to, and
 * that every third-party action is pinned to a full commit SHA. A trigger that widens by accident
 * (promote on every branch, release on a plain push) or a floating `@v4` is a supply-chain or
 * publish-safety regression, so it fails here rather than in review.
 */
const ROOT = join(import.meta.dir, "..", "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");

type Trigger = { branches?: string[]; tags?: string[] } | null;
type Workflow = {
	on: Record<string, Trigger>;
	concurrency?: { group: string; "cancel-in-progress": boolean };
};

async function load(file: string): Promise<{ text: string; workflow: Workflow }> {
	const text = await Bun.file(join(WORKFLOWS, file)).text();
	return { text, workflow: Bun.YAML.parse(text) as Workflow };
}

describe("workflow triggers", () => {
	for (const file of ["version.yml", "promote.yml", "alpha.yml"]) {
		test(`${file} runs on pushes to develop only`, async () => {
			const { workflow } = await load(file);
			expect(Object.keys(workflow.on)).toEqual(["push"]);
			expect(workflow.on.push?.branches).toEqual(["develop"]);
			expect(workflow.on.push?.tags).toBeUndefined();
		});
	}

	test("release.yml runs on v* tags only, never an alpha prerelease tag (v*-*)", async () => {
		const { workflow } = await load("release.yml");
		expect(Object.keys(workflow.on)).toEqual(["push"]);
		expect(workflow.on.push?.tags).toEqual(["v*", "!v*-*"]);
		expect(workflow.on.push?.branches).toBeUndefined();
	});

	test("ci.yml is workflow_dispatch only", async () => {
		const { workflow } = await load("ci.yml");
		expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
	});
});

type Step = { name?: string; run?: string; uses?: string };
type Job = {
	needs?: string | string[];
	environment?: string;
	permissions?: Record<string, string>;
	env?: Record<string, string>;
	steps: Step[];
};

describe("release.yml mcp-registry job", () => {
	async function job(): Promise<Job> {
		const { text } = await load("release.yml");
		const jobs = (Bun.YAML.parse(text) as { jobs: Record<string, Job> }).jobs;
		const found = jobs["mcp-registry"];
		if (!found) throw new Error("release.yml has no mcp-registry job");
		return found;
	}
	const script = (j: Job) => j.steps.map((step) => step.run ?? "").join("\n");

	test("runs after npm publish, on its own, with only an OIDC token and read access", async () => {
		const j = await job();
		expect(j.needs).toEqual(["publish"]);
		expect(j.permissions).toEqual({ contents: "read", "id-token": "write" });
		expect(j.environment).toBeUndefined();
	});

	test("installs a pinned mcp-publisher whose Sigstore bundle verifies, never releases/latest", async () => {
		const j = await job();
		expect(j.env?.MCP_PUBLISHER_VERSION).toMatch(/^v\d+\.\d+\.\d+$/);
		const run = script(j);
		expect(run).toContain("cosign verify-blob");
		expect(run).toContain(
			"https://github.com/modelcontextprotocol/registry/.github/workflows/release.yml@refs/tags/${MCP_PUBLISHER_VERSION}"
		);
		expect(run).not.toContain("releases/latest");
	});

	test("publishes the staged server.json over OIDC after checking npm carries its mcpName", async () => {
		const run = script(await job());
		expect(run).toContain("dist/npm/server.json");
		expect(run).toContain("mcpName");
		expect(run).toContain("login github-oidc");
		expect(run).toContain("publish");
		expect(run.indexOf("login github-oidc")).toBeLessThan(run.lastIndexOf("mcp-publisher publish"));
	});

	test("never checks out or installs the repo: it only reads the build artifact", async () => {
		const j = await job();
		expect(j.steps.some((step) => step.uses?.startsWith("actions/checkout"))).toBe(false);
		expect(script(j)).not.toMatch(/\bbun install\b|\bnpm (ci|install)\b/);
	});
});

describe("action pins", () => {
	const files = readdirSync(WORKFLOWS).filter((file) => /\.ya?ml$/.test(file));

	test("there are workflows to check", () => {
		expect(files).toContain("version.yml");
		expect(files).toContain("promote.yml");
	});

	for (const file of files) {
		test(`${file}: every uses: is a full commit SHA with a version comment`, async () => {
			const { text } = await load(file);
			const uses = text.split("\n").filter((line) => /^\s*-?\s*uses:/.test(line));
			for (const line of uses) {
				const target = line.replace(/^\s*-?\s*uses:\s*/, "");
				if (target.startsWith("./")) continue;
				expect(target).toMatch(/@[0-9a-f]{40} # v\d/);
			}
		});
	}
});

describe("pipeline wiring", () => {
	test("ci.yml diffs native changes against develop", async () => {
		const { text } = await load("ci.yml");
		expect(text).toContain("compare/develop...$SHA");
		expect(text).not.toContain("compare/main...");
	});

	test("ci.yml dispatches on develop for different SHAs never cancel each other", async () => {
		const { workflow } = await load("ci.yml");
		expect(workflow.concurrency?.["cancel-in-progress"]).toBe(true);
		expect(workflow.concurrency?.group).toStartWith("ci-");
		expect(workflow.concurrency?.group).toContain("github.ref }}");
		expect(workflow.concurrency?.group).toContain("github.ref == 'refs/heads/develop'");
		expect(workflow.concurrency?.group).toContain("inputs.signoff-sha");
	});

	// Signoff and every other ci.yml run replay turbo's cache: a task whose hash misses a file it reads
	// replays a stale green. The version PR's run is the last check before main, so it runs everything
	// from scratch: no turbo cache restored or read, and native whatever the diff touched.
	describe("the version PR's run is full and uncached", () => {
		type Step = { uses?: string; run?: string; if?: string; env?: Record<string, string> };
		type Job = { env?: Record<string, string>; steps: Step[]; outputs?: Record<string, string> };
		type CiWorkflow = {
			on: { workflow_dispatch: { inputs: Record<string, { type?: string; default?: unknown }> } };
			jobs: Record<string, Job>;
		};
		async function ci(): Promise<{ text: string; workflow: CiWorkflow }> {
			const text = await Bun.file(join(WORKFLOWS, "ci.yml")).text();
			return { text, workflow: Bun.YAML.parse(text) as CiWorkflow };
		}

		test("ci.yml takes a boolean `full` input, off by default", async () => {
			const { workflow } = await ci();
			expect(workflow.on.workflow_dispatch.inputs.full).toEqual(
				expect.objectContaining({ type: "boolean", default: false })
			);
		});

		test("a full run forces every turbo task and restores no turbo cache", async () => {
			const { workflow } = await ci();
			const checks = workflow.jobs.checks;
			expect(checks.env?.TURBO_FORCE).toBe("${{ inputs.full && 'true' || 'false' }}");
			const turboCache = checks.steps.find(
				(step) => step.uses?.startsWith("actions/cache") && step.uses && JSON.stringify(step).includes(".turbo/cache")
			);
			expect(turboCache?.if).toBe("${{ !inputs.full }}");
		});

		test("a full run builds and tests native whatever the diff touched", async () => {
			const { text } = await ci();
			expect(text).toContain('if [ "$FULL" = "true" ]; then echo "native=true" >> "$GITHUB_OUTPUT"; exit 0; fi');
		});

		test("version.yml dispatches the version PR's signoff run as full", async () => {
			const { text } = await load("version.yml");
			expect(text).toContain(
				'gh workflow run ci.yml --repo "$GITHUB_REPOSITORY" --ref "$ref" -f "signoff-sha=$sha" -f full=true'
			);
		});
	});

	test("release.yml refuses a tag that is not on main", async () => {
		const { text } = await load("release.yml");
		expect(text).toContain("merge-base --is-ancestor");
		expect(text).toContain("origin/main");
	});
});

describe("release.yml publish order", () => {
	type Step = { name?: string; run?: string };
	async function publishSteps(): Promise<Step[]> {
		const text = await Bun.file(join(WORKFLOWS, "release.yml")).text();
		const parsed = Bun.YAML.parse(text) as { jobs: { publish: { steps: Step[] } } };
		return parsed.jobs.publish.steps;
	}

	test("the GitHub release (with the ATF jar asset) goes up before npm, and the run waits until npm serves", async () => {
		const names = (await publishSteps()).map((step) => step.name ?? "");
		const release = names.indexOf("Publish GitHub release");
		const npm = names.indexOf("Publish to npm");
		const wait = names.indexOf("Wait until npm serves every package");
		expect(release).toBeGreaterThanOrEqual(0);
		expect(npm).toBeGreaterThan(release);
		expect(wait).toBeGreaterThan(npm);
	});

	test("the wait asks the registry, not npm's metadata cache", async () => {
		const wait = (await publishSteps()).find((step) => step.name === "Wait until npm serves every package");
		expect(wait?.run).toContain("--prefer-online");
		expect(wait?.run).toContain("dist/npm/warden-e2e/");
	});
});

describe("alpha.yml", () => {
	type Step = { name?: string; run?: string; uses?: string; if?: string };
	type Job = { needs?: string | string[]; permissions?: Record<string, string>; steps: Step[] };
	async function jobs(): Promise<Record<string, Job>> {
		const text = await Bun.file(join(WORKFLOWS, "alpha.yml")).text();
		return (Bun.YAML.parse(text) as { jobs: Record<string, Job> }).jobs;
	}

	test("queues, never cancels: a cancelled run can leave some packages published and others not", async () => {
		const { workflow } = await load("alpha.yml");
		expect(workflow.concurrency).toEqual({ group: "alpha", "cancel-in-progress": false });
	});

	test("versions as an uncommitted alpha snapshot before building", async () => {
		const build = (await jobs()).build;
		const runs = (build?.steps ?? []).map((step) => step.run ?? "");
		const snapshot = runs.findIndex((run) => run.includes("changeset version --snapshot alpha"));
		const binaries = runs.findIndex((run) => run.includes("build:release"));
		expect(snapshot).toBeGreaterThanOrEqual(0);
		expect(binaries).toBeGreaterThan(snapshot);
		expect(runs.join("\n")).not.toContain("git push");
		expect(runs.join("\n")).not.toContain("git commit");
	});

	test("the build job holds no publish credentials", async () => {
		const build = (await jobs()).build;
		expect(build?.permissions?.["id-token"]).toBeUndefined();
		expect(build?.permissions?.contents).toBe("read");
	});

	test("the publish job installs and runs no repo code", async () => {
		const publish = (await jobs()).publish;
		const runs = (publish?.steps ?? []).map((step) => step.run ?? "").join("\n");
		expect(runs).not.toContain("bun install");
		expect(runs).not.toContain("bun run");
		expect(publish?.steps.some((step) => step.uses?.startsWith("actions/checkout"))).toBe(false);
	});

	test("every npm publish goes under the alpha dist-tag, never latest", async () => {
		const { text } = await load("alpha.yml");
		const publishes = text.split("\n").filter((line) => /\bnpm publish\b/.test(line) && !line.trim().startsWith("#"));
		expect(publishes.length).toBeGreaterThan(0);
		for (const line of publishes) expect(line).toContain("--tag alpha");
	});

	test("the GitHub release is a prerelease that never becomes latest, made before npm publishes", async () => {
		const publish = (await jobs()).publish;
		const names = (publish?.steps ?? []).map((step) => step.name ?? "");
		const release = publish?.steps.find((step) => step.name === "Publish GitHub prerelease");
		expect(release?.run).toContain("--prerelease");
		expect(release?.run).toContain("--latest=false");
		expect(names.indexOf("Publish to npm under alpha")).toBeGreaterThan(names.indexOf("Publish GitHub prerelease"));
	});
});

describe("alpha.yml build matches release.yml build", () => {
	type Step = { run?: string; uses?: string };
	async function buildSteps(file: string): Promise<Step[]> {
		const text = await Bun.file(join(WORKFLOWS, file)).text();
		return (Bun.YAML.parse(text) as { jobs: { build: { steps: Step[] } } }).jobs.build.steps;
	}
	/** Commands that produce what gets published: `bun run --cwd <workspace> <script> [args]`. */
	function artifactCommands(steps: Step[]): string[] {
		return steps.flatMap((step) =>
			(step.run ?? "")
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.startsWith("bun run --cwd "))
		);
	}
	function actions(steps: Step[]): string[] {
		return steps.flatMap((step) => (step.uses ? [step.uses.replace(/@.*/, "")] : []));
	}

	test("every artifact-producing command in the release build also runs in the alpha build", async () => {
		const release = artifactCommands(await buildSteps("release.yml"));
		const alpha = artifactCommands(await buildSteps("alpha.yml"));
		expect(release.length).toBeGreaterThan(0);
		expect(release.filter((command) => !alpha.includes(command))).toEqual([]);
	});

	test("every toolchain action the release build sets up is set up in the alpha build", async () => {
		const ignored = new Set(["actions/upload-artifact"]);
		const release = actions(await buildSteps("release.yml")).filter((action) => !ignored.has(action));
		const alpha = actions(await buildSteps("alpha.yml"));
		expect(release.filter((action) => !alpha.includes(action))).toEqual([]);
	});
});

describe("alpha.yml viewer", () => {
	type Step = { name?: string; run?: string; uses?: string; if?: string; with?: Record<string, string> };
	type Job = {
		needs?: string | string[];
		environment?: string;
		permissions?: Record<string, string>;
		strategy?: { matrix: { include: { target: string }[] } };
		steps: Step[];
	};
	async function jobsOf(file: string): Promise<Record<string, Job>> {
		const text = await Bun.file(join(WORKFLOWS, file)).text();
		return (Bun.YAML.parse(text) as { jobs: Record<string, Job> }).jobs;
	}
	const needs = (job: Job | undefined) => [job?.needs ?? []].flat();
	const runs = (job: Job | undefined) => (job?.steps ?? []).map((step) => step.run ?? "").join("\n");

	test("builds the same viewer targets as release.yml, beside the CLI build", async () => {
		const alpha = (await jobsOf("alpha.yml")).viewer;
		const release = (await jobsOf("release.yml")).viewer;
		const targets = (job: Job | undefined) => (job?.strategy?.matrix.include ?? []).map((leg) => leg.target).sort();
		expect(targets(alpha)).toEqual(targets(release));
		expect(needs(alpha)).toEqual(["detect"]);
		expect(runs(alpha)).toContain("bun run --cwd apps/viewer pack:asset");
	});

	test("unsigned, with no publish credentials: the signing secrets stay in the release environment", async () => {
		const { text } = await load("alpha.yml");
		const viewer = (await jobsOf("alpha.yml")).viewer;
		expect(viewer?.environment).toBeUndefined();
		expect(viewer?.permissions?.["id-token"]).toBeUndefined();
		expect(viewer?.permissions?.contents).toBe("read");
		expect(text).not.toContain("secrets.APPLE_");
		expect(text).not.toContain("secrets.WINDOWS_");
	});

	test("never builds from a cache another workflow could write", async () => {
		const viewer = (await jobsOf("alpha.yml")).viewer;
		expect(viewer?.steps.some((step) => step.uses?.startsWith("Swatinem/rust-cache"))).toBe(false);
		expect(viewer?.steps.some((step) => step.uses?.startsWith("actions/cache"))).toBe(false);
	});

	test("publish waits for the viewer, lists its tarballs in SHA256SUMS and attaches them to the prerelease", async () => {
		const publish = (await jobsOf("alpha.yml")).publish;
		expect(needs(publish).sort()).toEqual(["build", "viewer"]);
		const names = (publish?.steps ?? []).map((step) => step.name ?? "");
		const sums = names.indexOf("List viewer assets in SHA256SUMS");
		expect(sums).toBeGreaterThanOrEqual(0);
		expect(names.indexOf("Publish GitHub prerelease")).toBeGreaterThan(sums);
		const release = publish?.steps.find((step) => step.name === "Publish GitHub prerelease");
		expect(release?.run).toContain("viewer-assets/warden-viewer-*.tgz");
		expect(runs(publish)).toContain("for target in darwin-arm64 darwin-x64 win32-x64");
	});
});

describe("build order: the helper tarball is packed before the binaries", () => {
	type Step = { name?: string; run?: string };
	async function buildSteps(file: string): Promise<Step[]> {
		const text = await Bun.file(join(WORKFLOWS, file)).text();
		const parsed = Bun.YAML.parse(text) as { jobs: { build: { steps: Step[] } } };
		return parsed.jobs.build.steps;
	}

	for (const file of ["release.yml", "alpha.yml"]) {
		test(`${file}: the binaries must carry the helper tarball's sha256`, async () => {
			const steps = await buildSteps(file);
			const names = steps.map((step) => step.name ?? "");
			const helper = names.indexOf("Build warden-simd");
			const stream = names.indexOf("Build warden-stream");
			const pack = names.indexOf("Pack warden-simd release asset");
			const binaries = names.indexOf("Build release binaries");
			expect(helper).toBeGreaterThanOrEqual(0);
			expect(pack).toBeGreaterThan(helper);
			expect(pack).toBeGreaterThan(stream);
			expect(binaries).toBeGreaterThan(pack);
			expect(steps[binaries]?.run).toContain("--require-helper-asset");
		});
	}
});
