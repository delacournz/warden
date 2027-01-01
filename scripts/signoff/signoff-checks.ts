/**
 * What a pull request has to pass before it can merge into `develop`, and which of it a given diff
 * actually needs.
 *
 * Pull requests are gated on commit statuses written from the authoring machine by
 * `scripts/signoff/signoff.ts`, not on GitHub Actions jobs. Every check here had already run locally
 * (prek, `bun test`, the agent that wrote the change) and then ran a second time on billed macOS
 * runners. `ci.yml` is now `workflow_dispatch`-only: the escape hatch for a machine that cannot run a
 * check, which writes the same statuses from CI (see .claude/skills/signoff).
 *
 * Two kinds of check, and the difference is the whole design:
 *
 *   `always: true`  — typecheck / check / test. Nothing can change without them being relevant, so
 *                     they run on every pull request.
 *   `always: false` — `native` (warden-simd), `viewer` (Tauri), `stream` (warden-stream), `docs` (site build),
 *                     `cpu-guard`. Path-gated, so most pull requests never run them.
 *
 * Only the umbrella `signoff` context is required by `develop`'s branch protection (`gh signoff
 * install`). The sub-contexts are written for the checks panel but gate nothing on their own:
 * `signoff.ts` withholds the umbrella unless every check the diff made applicable ran and passed, so
 * a path-gated or always-on check still blocks the merge — transitively. A required context that
 * never arrives would leave a pull request unmergeable forever, which is why the required list is
 * static and minimal.
 */

/** One process to spawn. `cwd` is repo-root-relative; omitted means the repo root. */
export type SignoffCommand = { argv: readonly string[]; cwd?: string };

export type SignoffCheck = {
	/** Status context, published as `signoff/<context>`. */
	context: string;
	/** Human label for the plan and the report. */
	label: string;
	/** Runs on every pull request. */
	always: boolean;
	/** Glob patterns against repo-relative changed paths. Empty means "always applicable". */
	paths: readonly string[];
	/** The workflow that still runs this check on `workflow_dispatch`, for the escape hatch. */
	workflow: string;
	/**
	 * `false` for a check that needs something only the authoring machine has (a bench run dir), so `ci.yml`
	 * cannot reproduce it and does not post its context. Omitted means `ci.yml` posts it too (drift test).
	 */
	mirroredInCi?: false;
	run: readonly SignoffCommand[];
	/**
	 * Resources this check holds for its whole run; `signoff.ts` never runs two checks naming the
	 * same one at once (see ./signoff-pool.ts).
	 */
	locks?: readonly string[];
};

/** Where the committed warden CPU baseline lives, repo-relative. */
export const CPU_BASELINE = "packages/e2e-bench/baselines/ios-warden.json";

/** The env var naming the bench run dir (or baseline-shaped file) the CPU guard compares against the baseline. */
export const BENCH_RUN_DIR_ENV = "WARDEN_BENCH_RUN_DIR";

/** The largest warden CPU-seconds-per-rep / RSS-peak growth over the baseline that still passes, in percent. */
export const CPU_GUARD_MAX_REGRESSION = "10%";

/**
 * Compares, never benchmarks: when the env var names no existing path the check prints a skip line and passes,
 * because a run dir exists only on a machine that ran the bench. It is a script so `signoff.ts` stays generic.
 */
const CPU_GUARD_SCRIPT = [
	`dir="\${${BENCH_RUN_DIR_ENV}:-}"`,
	`if [ -n "$dir" ] && [ -e "$dir" ]; then`,
	`exec bun run bench compare ${CPU_BASELINE} "$dir" --max-cpu-regression ${CPU_GUARD_MAX_REGRESSION}`,
	`fi`,
	`echo "skipped: no run dir (set ${BENCH_RUN_DIR_ENV} to a bench run dir to compare it with ${CPU_BASELINE})"`,
].join("\n");

/** The bare context branch protection requires. Emitted last, and only when everything passed. */
export const UMBRELLA_CONTEXT = "signoff";

/**
 * `warden-runner` compiled for iOS without signing (`generic/platform=iOS`, `CODE_SIGNING_ALLOWED=NO`): proves the
 * checked-in `WardenRunner.xcodeproj` and the sources it lists still build. `WARDEN_RUNNER_BUNDLE_ID` stands in for the
 * team-derived default, which needs `DEVELOPMENT_TEAM`.
 */
export const RUNNER_BUILD_ARGV = [
	"xcodebuild",
	"build-for-testing",
	"-project",
	"packages/e2e/native/ios-runner/WardenRunner.xcodeproj",
	"-scheme",
	"WardenRunner",
	"-destination",
	"generic/platform=iOS",
	"CODE_SIGNING_ALLOWED=NO",
	"WARDEN_RUNNER_BUNDLE_ID=nz.co.delacour.warden.runner.ci",
] as const;

export const SIGNOFF_CHECKS: readonly SignoffCheck[] = [
	{
		context: "typecheck",
		label: "typecheck",
		always: true,
		paths: [],
		workflow: "ci.yml",
		run: [{ argv: ["bunx", "turbo", "typecheck"] }],
	},
	{
		context: "check",
		label: "check (lint + format)",
		always: true,
		paths: [],
		workflow: "ci.yml",
		run: [{ argv: ["bunx", "turbo", "check"] }],
	},
	{
		context: "test",
		label: "test",
		always: true,
		paths: [],
		workflow: "ci.yml",
		run: [{ argv: ["bunx", "turbo", "test"] }],
	},
	{
		context: "native",
		label: "native (warden-simd, warden-runner)",
		always: false,
		paths: ["packages/e2e/native/**"],
		workflow: "ci.yml",
		// Swift, links idb's library package: deps (pinned idb tarball) + build + swift test against
		// fixtures, no simulator. macOS only.
		run: [
			{ argv: ["bun", "run", "--cwd", "packages/e2e", "native:deps"] },
			{ argv: ["bun", "run", "--cwd", "packages/e2e", "native:build"] },
			{ argv: ["swift", "test", "--package-path", "packages/e2e/native/ios"] },
			// warden-runner (real devices, XCUITest): RunnerCore's `swift test` runs on macOS, and the Xcode project
			// must still compile for iOS. Unsigned: no team, no device, no profile.
			{ argv: ["swift", "test", "--package-path", "packages/e2e/native/ios-runner/RunnerCore"] },
			{ argv: [...RUNNER_BUILD_ARGV] },
		],
		// SwiftPM holds an exclusive lock on its build dir; never two Swift builds at once.
		locks: ["swiftpm"],
	},
	{
		context: "viewer",
		label: "viewer (cargo test)",
		always: false,
		// crates/warden-rtc is the viewer's own RTP code, shared with the stream publisher; test:rust runs both.
		paths: ["apps/desktop/**", "crates/warden-rtc/**", "packages/embed/**"],
		workflow: "ci.yml",
		// The TS side (typecheck, check, bun test) is already covered by the always-on checks. Rust needs the
		// frontend built first: tauri::generate_context! reads `frontendDist` at compile time.
		run: [
			{ argv: ["bun", "run", "--cwd", "apps/desktop", "build:frontend"] },
			{ argv: ["bun", "run", "--cwd", "apps/desktop", "test:rust"] },
		],
		// Cargo holds an exclusive lock on its target dir; never two builds of it at once.
		locks: ["viewer-cargo"],
	},
	{
		context: "stream",
		label: "stream (cargo test warden-stream, warden-rtc)",
		always: false,
		// The device stream publisher and the RTP crate it shares with the viewer. Its loopback tests run a real
		// WebRTC session over 127.0.0.1, no device.
		paths: ["crates/warden-stream/**", "crates/warden-rtc/**"],
		workflow: "ci.yml",
		run: [
			{ argv: ["cargo", "test", "--manifest-path", "crates/warden-rtc/Cargo.toml"] },
			{ argv: ["cargo", "test", "--manifest-path", "crates/warden-stream/Cargo.toml"] },
		],
		// crates/warden-rtc's target dir is shared with the viewer check (test:rust builds it too).
		locks: ["viewer-cargo"],
	},
	{
		context: "docs",
		label: "docs (production build)",
		always: false,
		// Typecheck and tests resolve each package's own copy of a dependency; Nitro bundles from the root
		// node_modules, so only a build catches a wrong version hoisted there. Any workspace's package.json can move
		// that tree, not just apps/docs'.
		paths: ["apps/docs/**", "packages/e2e-bench/**", "**/package.json", "bun.lock", "bunfig.toml", "patches/**"],
		workflow: "ci.yml",
		run: [{ argv: ["bun", "run", "--filter=@delacour/warden-docs", "build"] }],
	},
	{
		context: "changeset",
		label: "changeset (shipping change carries a valid changeset)",
		always: false,
		// Mirrors SHIPPING_GLOBS in ./changeset-guard.ts; a changeset file or a package.json edit is checked too.
		paths: [
			"apps/cli/**",
			"packages/e2e/**",
			"packages/core/**",
			"packages/perf/**",
			"packages/warden-api/src/**",
			"packages/warden-api/package.json",
			"packages/types/**",
			"packages/embed/**",
			"skills/warden/**",
			".changeset/**",
			"**/CHANGELOG.md",
			"**/package.json",
		],
		workflow: "ci.yml",
		run: [{ argv: ["bun", "scripts/signoff/changeset-guard.ts"] }],
	},
	{
		context: "cpu-guard",
		label: "warden CPU guard (bench compare vs baseline)",
		always: false,
		paths: ["packages/e2e/**", "apps/cli/src/agent-ui/**"],
		workflow: "ci.yml",
		mirroredInCi: false,
		run: [{ argv: ["sh", "-c", CPU_GUARD_SCRIPT] }],
	},
];

/** The always-on contexts, in declaration order. */
export const ALWAYS_CONTEXTS: readonly string[] = SIGNOFF_CHECKS.filter((check) => check.always).map(
	(check) => check.context
);

/** Exactly what `develop`'s branch protection must require — see the header. */
export const REQUIRED_CONTEXTS: readonly string[] = [UMBRELLA_CONTEXT];

export type PlannedCheck = {
	check: SignoffCheck;
	applicable: boolean;
	/** Why it was skipped. Empty when applicable. */
	reason: string;
	/** Skipped by `--only` / `--skip` although the diff needed it. Withholds the umbrella. */
	filtered: boolean;
};

/** Files that can never affect a path-gated check. Nothing here imports a markdown file. */
const IGNORED_PATHS = ["**/*.md"] as const;

/** Markdown that still counts: the embedded skill ships, and changesets/changelogs are what the changeset check reads. */
const KEPT_MARKDOWN = ["skills/warden/**", ".changeset/**", "**/CHANGELOG.md"] as const;

/** Whether any changed path matches any of the check's globs. */
function matches(changed: readonly string[], patterns: readonly string[]): boolean {
	const globs = patterns.map((pattern) => new Bun.Glob(pattern));
	return changed.some((file) => globs.some((glob) => glob.match(file)));
}

/**
 * Resolve a changed-file list into the full check plan — every check, applicable or not, so the
 * report can state what was skipped and why rather than silently omitting it.
 */
export function planChecks(changed: readonly string[]): PlannedCheck[] {
	const ignored = IGNORED_PATHS.map((pattern) => new Bun.Glob(pattern));
	const kept = KEPT_MARKDOWN.map((pattern) => new Bun.Glob(pattern));
	const relevant = changed.filter(
		(file) => kept.some((glob) => glob.match(file)) || !ignored.some((glob) => glob.match(file))
	);
	return SIGNOFF_CHECKS.map((check) => {
		if (check.always || matches(relevant, check.paths)) {
			return { check, applicable: true, reason: "", filtered: false };
		}
		return { check, applicable: false, reason: `no files matched ${check.paths.join(", ")}`, filtered: false };
	});
}

export type CheckFilters = { only: readonly string[]; skip: readonly string[] };

/**
 * Apply `--only` / `--skip`. Excluding a check the diff needed marks it `filtered`, so the run can
 * still write the sub-contexts that passed but never the umbrella: a partial run is not a signoff.
 */
export function applyFilters(plan: readonly PlannedCheck[], filters: CheckFilters): PlannedCheck[] {
	return plan.map((entry) => {
		if (!entry.applicable) return entry;
		if (filters.only.length > 0 && !filters.only.includes(entry.check.context)) {
			return { ...entry, applicable: false, filtered: true, reason: "excluded by --only" };
		}
		if (filters.skip.includes(entry.check.context)) {
			return { ...entry, applicable: false, filtered: true, reason: "excluded by --skip" };
		}
		return entry;
	});
}
