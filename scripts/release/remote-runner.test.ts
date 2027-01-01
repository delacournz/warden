import { beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * remote-runner.yml's golden cache: each step's script runs against a stub `warden`. A cache that is missing, broken or
 * unreachable only costs the build it would have saved, and the image is saved before anyone can reach the Mac.
 */
const ROOT = join(import.meta.dir, "..", "..");
const GOLDEN = "warden-golden-iphone-17-684bcd1f1b-r2";

/** Each script run spawns bash plus a few tools: seconds on a loaded runner. */
setDefaultTimeout(30_000);

type Step = {
	name?: string;
	id?: string;
	if?: string;
	run?: string;
	uses?: string;
	with?: Record<string, string>;
	"continue-on-error"?: boolean;
};
type Workflow = { jobs: Record<string, { steps: Step[] }> };

const read = (...path: string[]): string => readFileSync(join(ROOT, ...path), "utf8");
const workflow = Bun.YAML.parse(read(".github", "workflows", "remote-runner.yml")) as Workflow;
const steps = workflow.jobs.runner?.steps ?? [];

function stepNamed(name: string): Step {
	const step = steps.find((candidate) => candidate.name === name);
	if (!step) throw new Error(`no step named ${name}`);
	return step;
}

let tmp: string;

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "warden-remote-runner-"));
	mkdirSync(join(tmp, "bin"));
	stub("scrub", "cat");
});

function stub(name: string, body: string): void {
	const file = join(tmp, "bin", name);
	writeFileSync(file, `#!/bin/sh\n${body}\n`);
	chmodSync(file, 0o755);
}

type Ran = { code: number; text: string; output: string };

function run(name: string): Ran {
	const output = join(tmp, "output");
	writeFileSync(output, "");
	const ran = Bun.spawnSync(["/bin/bash", "-e", "-o", "pipefail", "-c", stepNamed(name).run ?? ""], {
		env: {
			PATH: `${join(tmp, "bin")}:${process.env.PATH ?? ""}`,
			HOME: tmp,
			RUNNER_TEMP: tmp,
			RUNNER_OS: "macOS",
			RUNNER_ARCH: "ARM64",
			GITHUB_OUTPUT: output,
			GOLDEN_PROFILE: "iphone-17",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	return { code: ran.exitCode, text: `${ran.stdout}${ran.stderr}`, output: readFileSync(output, "utf8") };
}

describe("remote-runner.yml golden cache key", () => {
	const KEY_STEP = "Key the golden cache";

	test("is the e2e action's key, so either workflow's saved golden serves the other", () => {
		stub("warden", `case "$2" in key) echo ${GOLDEN} ;; ls) echo '[]' ;; esac`);
		const format = /GOLDEN_ARCHIVE_FORMAT = (\d+);/.exec(read("packages", "core", "src", "golden", "golden.ts"))?.[1];
		const prefix = /DEFAULT_CACHE_PREFIX = "([^"]+)"/.exec(read("apps", "cli", "src", "ci-cache.ts"))?.[1];
		const ran = run(KEY_STEP);
		expect(ran.code).toBe(0);
		expect(ran.output).toBe(`key=${prefix}-macOS-ARM64-${GOLDEN}-a${format}\n`);
	});

	test("a Mac that already has the golden restores and saves nothing", () => {
		stub("warden", `case "$2" in key) echo ${GOLDEN} ;; ls) echo '[{"name":"${GOLDEN}"}]' ;; esac`);
		const ran = run(KEY_STEP);
		expect(ran.code).toBe(0);
		expect(ran.output).toBe("");
	});

	test("no key, or one that is not a golden's name: goes on without the cache", () => {
		for (const body of ["exit 1", "echo 'x\ny=z'"]) {
			stub("warden", body);
			const ran = run(KEY_STEP);
			expect(ran.code).toBe(0);
			expect(ran.output).toBe("");
		}
	});
});

describe("remote-runner.yml golden import and export", () => {
	test("a restored golden is imported", () => {
		stub("warden", `echo "$@" >>"${tmp}/calls"; echo '[{"name":"${GOLDEN}","imported":true}]'`);
		const ran = run("Import the golden simulator");
		expect(ran.code).toBe(0);
		expect(readFileSync(join(tmp, "calls"), "utf8")).toBe(`golden import ${tmp}/warden-goldens --json\n`);
		expect(ran.text).not.toContain("::warning");
	});

	test("an archive warden skips, or an import that fails, warns and leaves the build to the next step", () => {
		for (const body of [`echo '[{"name":"${GOLDEN}","imported":false,"reason":"stale"}]'`, "exit 1"]) {
			stub("warden", body);
			const ran = run("Import the golden simulator");
			expect(ran.code).toBe(0);
			expect(ran.text).toContain("::warning");
		}
	});

	test("export allows an unsettled golden; a failed one is a warning and nothing is saved", () => {
		stub("warden", `echo "$@" >>"${tmp}/calls"`);
		const ran = run("Export the golden simulator");
		expect(ran.output).toBe("exported=true\n");
		expect(readFileSync(join(tmp, "calls"), "utf8")).toBe(
			`golden export ${tmp}/warden-goldens --allow-unsettled --profile iphone-17\n`
		);
		stub("warden", "exit 1");
		const failed = run("Export the golden simulator");
		expect(failed.code).toBe(0);
		expect(failed.output).toBe("");
		expect(failed.text).toContain("::warning");
	});

	test("no simulator id reaches the public log", () => {
		const udid = "3AF4EEA0-87BD-4FF2-9A7E-0F6031EE47FA";
		stub("warden", `echo "imported ${udid}" >&2; echo '[{"name":"${GOLDEN}","imported":true,"udid":"${udid}"}]'`);
		expect(run("Import the golden simulator").text).not.toContain(udid);
		expect(run("Export the golden simulator").text).not.toContain(udid);
	});
});

describe("remote-runner.yml golden cache order", () => {
	const at = (name: string): number => steps.indexOf(stepNamed(name));

	test("restore, import, build, export, save, then online: nobody can reach the Mac before the image is saved", () => {
		const order = [
			"Enroll",
			"Key the golden cache",
			"Restore the golden simulator",
			"Import the golden simulator",
			"Build the golden simulator",
			"Export the golden simulator",
			"Save the golden simulator",
			"Start the uplink",
		].map(at);
		expect(order).toEqual([...order].sort((a, b) => a - b));
	});

	test("both cache steps use the e2e action's path and cannot fail the job; a hit is never saved again", () => {
		const restore = stepNamed("Restore the golden simulator");
		const save = stepNamed("Save the golden simulator");
		for (const step of [restore, save]) {
			// the path is part of the cache's version: another spelling never matches the e2e action's entry
			expect(step.with?.path).toBe("~/warden-goldens");
			expect(step["continue-on-error"]).toBe(true);
		}
		expect(read(".github", "actions", "e2e", "action.yml")).toContain(restore.uses ?? "missing");
		expect(stepNamed("Export the golden simulator").if).toContain("cache-hit != 'true'");
		expect(save.if).toBe("steps.golden-export.outputs.exported == 'true'");
	});
});

describe("remote-runner.yml golden steps per profile", () => {
	const GOLDEN_STEPS = [
		"Key the golden cache",
		"Restore the golden simulator",
		"Import the golden simulator",
		"Build the golden simulator",
		"Export the golden simulator",
		"Save the golden simulator",
	];

	/** An `if` of `a == 'x' && b != 'y'` clauses; a value nothing set is empty, as on Actions. */
	function holds(condition: string, values: Record<string, string>): boolean {
		return condition.split(" && ").every((clause) => {
			const [, name, operator, literal] = /^([\w.-]+) (==|!=) '([^']*)'$/.exec(clause) ?? [];
			if (!name) throw new Error(`cannot evaluate ${clause}`);
			return ((values[name] ?? "") === literal) === (operator === "==");
		});
	}

	/** The golden steps that run on a cache miss, when each step that runs sets its outputs and a skipped one sets none. */
	function stepsRun(profile: string): string[] {
		const outputs: Record<string, Record<string, string>> = {
			"golden-key": { key: "some-key" },
			"golden-cache": { "cache-hit": "false" },
			"golden-export": { exported: "true" },
		};
		const values: Record<string, string> = { "inputs.profile": profile };
		return GOLDEN_STEPS.filter((name) => {
			const step = stepNamed(name);
			if (!holds(step.if ?? "", values)) return false;
			for (const [key, value] of Object.entries(outputs[step.id ?? ""] ?? {})) {
				values[`steps.${step.id}.outputs.${key}`] = value;
			}
			return true;
		});
	}

	test("`none` or an empty profile skips the build and every cache step", () => {
		expect(stepsRun("none")).toEqual([]);
		expect(stepsRun("")).toEqual([]);
	});

	test("a profile with no cached golden runs all of them but the import", () => {
		expect(stepsRun("iphone-17")).toEqual(GOLDEN_STEPS.filter((name) => name !== "Import the golden simulator"));
	});
});
