import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hasFlag, helpCommands, listedByRootHelp, scopeOf, sections } from "./cli-reference";

const ROOT = join(import.meta.dir, "..", "..", "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const SNAPSHOT = read("apps/cli/src/__snapshots__/help.test.ts.snap");
const COMMANDS = helpCommands(SNAPSHOT);
const SECTIONS = sections(read("apps/docs/content/docs/reference/cli.mdx"));

/** Why a command is left out of the reference. */
const WORKER = "internal: a process warden starts itself, absent from `warden --help`";

/** Commands the snapshot walks (every registered one) that the reference leaves out on purpose, each with why. */
const OMITTED_COMMANDS: Readonly<Record<string, string>> = {
	"__affected-graph": WORKER,
	"__android-host": WORKER,
	"__driver-serve": WORKER,
	"__device-stream": WORKER,
	"__far-release": WORKER,
	"__host-forward": WORKER,
	"__host-keepalive": WORKER,
	"__host-recv": WORKER,
	"__host-send": WORKER,
	"__host-serve": WORKER,
	"__host-tunnel": WORKER,
	"__relay-dial": WORKER,
	"__ios-runner-host": WORKER,
	"__ios-runner-restart": WORKER,
	__netproxy: WORKER,
	"__route-ticker": WORKER,
	__scheduler: WORKER,
	"ui-collect": WORKER,
	"perf-collect": WORKER,
	__complete: "internal: what the tab-completion scripts call on every tab",
};

/**
 * Flags documented once for the whole page, not per command. `--json` and its exceptions are in the introduction;
 * `--help` is on every command.
 */
const GLOBAL_FLAGS = new Set(["--json", "--help"]);

/**
 * Commands whose section says "takes the flags of another command" instead of repeating them. `statedBy` is the
 * sentence that says so: without it the inheritance does not count.
 */
const INHERITS: Readonly<Record<string, { from: readonly string[]; statedBy: string; except?: readonly string[] }>> = {
	run: { from: ["claim"], statedBy: "Takes every `claim` flag" },
	batch: { from: ["run", "claim"], statedBy: "Takes every `run` flag" },
	e2e: {
		from: ["batch", "run", "claim", "affected"],
		statedBy: "Takes every `batch` flag",
		except: ["--jobs", "--jobs-from"],
	},
	dev: { from: ["claim"], statedBy: "claim options apply" },
};

function documentsFlag(path: string, flag: string): boolean {
	const scope = scopeOf(path, SECTIONS);
	if (hasFlag(scope, flag)) return true;
	const inherited = INHERITS[path];
	if (!inherited || inherited.except?.includes(flag) || !scope.includes(inherited.statedBy)) return false;
	return inherited.from.some((from) => hasFlag(scopeOf(from, SECTIONS), flag));
}

describe("the CLI reference matches --help", () => {
	test("the snapshot parses into commands and flags", () => {
		expect(COMMANDS.length).toBeGreaterThan(100);
		expect(COMMANDS.find((c) => c.path === "host attach")?.flags).toContain("--bare-android");
		expect(COMMANDS.find((c) => c.path === "perf metrics")?.flags).toContain("--watch");
	});

	test("every command and subcommand has a section, or a row in its parent's", () => {
		const missing = COMMANDS.map((c) => c.path).filter(
			(path) => scopeOf(path, SECTIONS) === "" && !(path in OMITTED_COMMANDS)
		);
		expect(missing).toEqual([]);
	});

	test("every flag of a command is in that command's section", () => {
		const missing = COMMANDS.filter((c) => !(c.path in OMITTED_COMMANDS)).flatMap((c) =>
			c.flags
				.filter((flag) => !GLOBAL_FLAGS.has(flag) && !documentsFlag(c.path, flag))
				.map((flag) => `${c.path} ${flag}`)
		);
		expect(missing).toEqual([]);
	});

	test("omissions name commands that still exist and that `warden --help` does not list", () => {
		const paths = new Set(COMMANDS.map((c) => c.path));
		const omitted = Object.keys(OMITTED_COMMANDS);
		expect(omitted.filter((path) => !paths.has(path))).toEqual([]);
		expect(omitted.filter((path) => listedByRootHelp(SNAPSHOT, path))).toEqual([]);
	});
});
