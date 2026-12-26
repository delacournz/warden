import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** `.github/workflows/host-matrix.yml`: its jobs can run on a Mac of our own, which outlives them. */
type Step = {
	if?: string;
	name?: string;
	uses?: string;
	run?: string;
	with?: { name?: string; "compiler-cache"?: string };
	env?: { WARDEN_HOME?: string };
};
type Job = { steps?: Step[] };

const ROOT = join(import.meta.dir, "..", "..");
const workflow = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", "host-matrix.yml"), "utf8")) as {
	jobs: Record<string, Job>;
};
const jobs = Object.entries(workflow.jobs);
const stepsOf = (job: string): Step[] => workflow.jobs[job]?.steps ?? [];

/** A workflow expression, spelled so that no string here looks like a template literal. */
const expression = (body: string): string => ["$", "{{ ", body, " }}"].join("");

const SHIM = "Run warden from this checkout";
const shimSteps = jobs.flatMap(([job]) => stepsOf(job).flatMap((s) => (s.name === SHIM ? [{ job, step: s }] : [])));

describe("warden from this checkout", () => {
	test("every job that runs on a Mac has the step", () => {
		expect(shimSteps.map((s) => s.job).sort()).toEqual(["android", "loopback", "tailnet-host", "tailnet-laptop"]);
	});

	test.each(shimSteps)("$job leaves the machine's own warden alone", async ({ job, step }) => {
		// left in the OS temp dir: a few bytes
		const dir = mkdtempSync(join(tmpdir(), `hm-workflow-${job}-`));
		const [home, runnerTemp] = [join(dir, "home"), join(dir, "runner-temp")];
		for (const path of [join(home, ".local", "bin"), runnerTemp]) mkdirSync(path, { recursive: true });
		// as `warden install` may leave it: a link, whose target a redirect would overwrite
		const installed = join(dir, "installed-warden");
		writeFileSync(installed, "the machine's warden");
		chmodSync(installed, 0o755);
		symlinkSync(installed, join(home, ".local", "bin", "warden"));
		const githubPath = join(dir, "github-path");
		writeFileSync(githubPath, "");

		const child = Bun.spawn(["bash", "-eo", "pipefail", "-c", step.run ?? "false"], {
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				RUNNER_TEMP: runnerTemp,
				GITHUB_PATH: githubPath,
				GITHUB_WORKSPACE: "/checkout",
			},
		});

		expect(await child.exited).toBe(0);
		expect(readFileSync(installed, "utf8")).toBe("the machine's warden");
		expect(readFileSync(githubPath, "utf8")).toBe(`${join(runnerTemp, "bin")}\n`);
		expect(readFileSync(join(runnerTemp, "bin", "warden"), "utf8")).toContain(
			'exec bun "/checkout/apps/cli/src/cli.ts"'
		);
	});

	// the e2e action's ccache install puts ~/.local/bin ahead on PATH, and with it an installed warden
	test("the e2e action installs no ccache on a Mac of our own", () => {
		const builds = jobs.flatMap(([job]) => stepsOf(job).filter((s) => s.uses === "./.github/actions/e2e"));
		expect(builds.length).toBe(2);
		for (const build of builds) {
			expect(build.with?.["compiler-cache"]).toBe(expression("runner.environment == 'github-hosted'"));
		}
	});
});

// a checkout's CLI opens (and may migrate) the store it is pointed at: not the one the installed warden reads
test("the Android leg builds the APK in a warden home of its own, and seeds the matrix from it", () => {
	const build = stepsOf("android").find((s) => s.name === "Build the example APK");
	const matrix = stepsOf("android").find((s) => s.name === "Run the host matrix");

	expect(build?.env?.WARDEN_HOME).toBe(`${expression("runner.temp")}/warden-build-home`);
	expect(matrix?.run).toContain('--seed-builds "$RUNNER_TEMP/warden-build-home/builds"');
});

describe("the tailnet laptop's wait for its host", () => {
	const wait = stepsOf("tailnet-laptop").find((s) => s.name === "Wait for the host");

	/** Run the step against a `gh` that only finds the artifact named `published`; `sleep` ends the wait after 3 turns. */
	async function run(published: string): Promise<{ code: number; asked: string }> {
		const dir = mkdtempSync(join(tmpdir(), "hm-workflow-wait-"));
		const bin = join(dir, "bin");
		mkdirSync(bin);
		const asked = join(dir, "asked");
		const gh = [
			"#!/bin/bash",
			`echo "$7" >> ${asked}`,
			`[ "$7" = "${published}" ] || exit 1`,
			'mkdir -p "$9" && echo "warden host add ci --ssh me@100.1.2.3:22022" > "$9/host-add.txt"',
		];
		writeFileSync(join(bin, "gh"), `${gh.join("\n")}\n`, { mode: 0o755 });
		writeFileSync(join(bin, "sleep"), `#!/bin/sh\n[ "$(wc -l < ${asked})" -lt 6 ] || kill $PPID\n`, { mode: 0o755 });
		const child = Bun.spawn(["bash", "-eo", "pipefail", "-c", wait?.run ?? "false"], {
			env: {
				PATH: `${bin}:${process.env.PATH ?? ""}`,
				RUNNER_TEMP: dir,
				GITHUB_RUN_ID: "1",
				GITHUB_RUN_ATTEMPT: "2",
				GITHUB_REPOSITORY: "o/r",
			},
			stdout: "ignore",
			stderr: "ignore",
		});
		const code = await child.exited;
		return { code, asked: readFileSync(asked, "utf8") };
	}

	test("goes on once this attempt's host add line is there", async () => {
		expect((await run("tailnet-host-add-2")).code).toBe(0);
	});

	test("ends at once when the host job says it failed", async () => {
		const { code, asked } = await run("tailnet-host-failed-2");
		expect(code).toBe(1);
		expect(asked.trim().split("\n")).toEqual(["tailnet-host-add-2", "tailnet-host-failed-2"]);
	});

	test("the host job publishes that marker when it fails or is cancelled", () => {
		const marker = stepsOf("tailnet-host").find(
			(s) => s.with?.name === `tailnet-host-failed-${expression("github.run_attempt")}`
		);
		expect(marker?.if).toBe("failure() || cancelled()");
	});
});

// `doctor --fetch-helper` downloads the released version's helper, which is not this checkout's
test("the tailnet host serves the warden-simd of this checkout, built as for the loopback legs", () => {
	const names = [
		"Pick the newest Xcode for the helper build",
		"Restore warden-simd",
		"Build warden-simd from this checkout",
	];
	const helperSteps = (job: string) => stepsOf(job).filter((s) => names.includes(s.name ?? ""));

	expect(helperSteps("tailnet-host")).toEqual(helperSteps("loopback"));
	expect(helperSteps("tailnet-host").map((s) => s.name)).toEqual(names);
	const commands = jobs.flatMap(([job]) => stepsOf(job).map((s) => s.run ?? ""));
	expect(commands.filter((run) => run.includes("--fetch-helper"))).toEqual([]);
});
