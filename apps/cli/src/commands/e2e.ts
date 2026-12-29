import { join, resolve } from "node:path";
import type { Affected, Suite } from "@delacour/warden-core/affected/affected";
import {
	type E2eDeviceLeg,
	type E2eIsolation,
	type E2ePhysical,
	type E2eSuiteConfig,
	e2eMetroSchema,
	suiteIsolation,
} from "@delacour/warden-core/affected/affected.schema";
import { compiledBinary } from "@delacour/warden-core/affected/graph-process";
import type { SelectedSpec, Selection } from "@delacour/warden-core/affected/select";
import { readySpec } from "@delacour/warden-core/batch/preset";
import { appSwitches } from "@delacour/warden-core/builds/app-option.schema";
import { type BuildKind, DEFAULT_E2E_KIND } from "@delacour/warden-core/builds/kinds";
import { resolveCameraConfig } from "@delacour/warden-core/conditions/conditions.config";
import {
	DEFAULT_SPEC_ACTION_TIMEOUT,
	DEFAULT_SPEC_ASSERTION_TIMEOUT,
	DEFAULT_SPEC_TIMEOUT,
} from "@delacour/warden-core/config.defaults";
import { parseDuration } from "@delacour/warden-core/duration";
import { resolveHeadless } from "@delacour/warden-core/headless";
import { isCi } from "@delacour/warden-core/owner";
import { checkIosRuntime } from "@delacour/warden-core/providers/ios";
import { DEFAULT_SLIM_PROFILE, type SlimProfile, validateProfile } from "@delacour/warden-core/sims/slim.profile";
import type { Platform } from "@delacour/warden-core/types";
import type { TestResult } from "@delacour/warden-e2e/runner/results";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";
import { selfCommand } from "../autogc";
import type { DeviceSetup, DeviceSetupSpec } from "../batch/setup";
import { realPath, type TrackedSpec } from "../batch/spec-progress";
import type { WarmConnect } from "../batch/warm-drivers";
import {
	type ClaimFlags,
	type ClaimFlagValues,
	isPhysicalClaim,
	type PhysicalOptionValues,
	parseClaimFlags,
	resolveOwner,
	withClaimOptions,
	withNamedPhysical,
	withPhysicalOptions,
} from "../claim-flags";
import { type Command, defineCommand } from "../command";
import type { CommandContext } from "../context";
import type { E2eEventJson, E2eReportJson } from "../contracts/e2e.schema";
import { SCHEMA_VERSIONS } from "../contracts/versions";
import {
	findBun,
	NETPROXY_SUBCOMMAND,
	parsePerfFlag,
	runnerArgv,
	type SpecEnvOptions,
	specEnv,
} from "../e2e/bun-runner";
import { selectPreload } from "../e2e/e2e-runtime";
import { attemptOut, type JobPlan, jobPlan, type ShardRuns, shardRuns } from "../e2e/jobs";
import { type LaunchPlan, specBundleId, specDevClientScheme, specLaunchArgs } from "../e2e/launch";
import { annotations, commonFailure, githubTarget, stepSummary, testEvent, testTotals } from "../e2e/report-output";
import { type E2eTiming, runTiming, timingLine } from "../e2e/timing";
import { exitGate, type RunShape, type SpecVerdict, type Verdicts, verdicts } from "../e2e/verdicts";
import type { ReplaceHost } from "../hosts/acquire-host";
import type { HostClaimFlags } from "../hosts/claim";
import { type AppFlagValues, buildAppIntoCache, withLeaseOptions } from "../lease-session";
import { emit, note, reportError, success, warn } from "../output";
import { canPrompt, pickPhysicalArgs, reportPick } from "../physical-pick";
import { currentBuild } from "../update/build-info";
import { type AffectedOpts, explain, runAffected, selectedSpecs } from "./affected";
import {
	type BatchArgs,
	type BatchDeps,
	type BatchLeg,
	clampToJobs,
	type DeviceWarmReport,
	defaultBatchDeps,
	type MetroPlan,
	parseBatchArgs,
	type RemoteRun,
	runSession,
	type SessionHooks,
	type SessionResult,
	withBatchOptions,
} from "./batch";

/** Commander option values of `warden e2e`. */
export type E2eOpts = ClaimFlagValues &
	AppFlagValues &
	PhysicalOptionValues &
	Omit<AffectedOpts, "json" | "strict"> & {
		json?: true;
		/** `--json-lines`: stdout is one JSON event per line (each test as it finishes, then the report) */
		jsonLines?: true;
		port: string[];
		retry: string;
		passes: string;
		serve?: string;
		serveReady?: string;
		serveTimeout: string;
		jobTimeout?: string;
		/** `--devices`: which `e2e.<suite>.devices` legs run */
		devices?: string;
		record?: string;
		logs?: string;
		tui: boolean;
		report?: string;
		dryRun?: true;
		/** `--build-only`: build the app the run would install into the cache, then stop (no device, no spec) */
		buildOnly?: true;
		/** false = `--no-shutdown` */
		shutdown: boolean;
		/** false = `--no-warm` (default true) */
		warm?: boolean;
		/** `--perf[=captures]`: record a perf session around every attempt */
		perf?: string | true;
		/** `--dev`: the dev client (kind `dev`) on warden's Metro */
		dev?: true;
		/** `--a11y`: iOS apps launch with the injected library even when the suite sets no `a11y` */
		a11y?: true;
		/** `--keychain-acl` / `--no-keychain-acl`: iOS sims enforce Keychain access control (over the suite's `keychainAcl`) */
		keychainAcl?: boolean;
		/** `--host <name|auto|cloud>`: run on a host's devices */
		host?: string;
	};

export type E2eReport = {
	/** the `warden.e2e.report` contract version */
	schemaVersion: (typeof SCHEMA_VERSIONS)["warden.e2e.report"];
	suite: string;
	platform: Platform;
	base?: string;
	/** `device`: one spec process per device ran a shard of the specs; `spec`: one process per spec */
	isolate: E2eIsolation;
	ok: boolean;
	/** iOS: the run kept its devices' Simulator.app windows closed */
	headless: boolean;
	batchDir?: string;
	specs: SpecVerdict[];
	/** under CI: spec files with a `test.only` left in (the run fails) */
	only?: string[];
	/** per-device setup outcomes, when the suite has a `setup` */
	setup?: DeviceSetup[];
	/** iOS: per-device driver warm-up outcomes (`axRecovery`: a wedged accessibility service it found and what became of it) */
	warm?: DeviceWarmReport[];
	/** the run stopped before any spec: a phone's runner would not start (`device_locked`, ...) */
	error?: { code: string; message: string; udid: string };
	/** where the run's wall time went (ms): setup → tests → teardown; absent when no spec ran */
	timing?: E2eTiming;
};

/** The suite's retry / passes and device request (count, profile, runtime, biometrics, camera, ports) as option values. */
function suiteDeviceOpts(suite: Suite["config"]): Partial<E2eOpts> {
	return {
		retry: String(suite.retry),
		passes: String(suite.passes),
		...(suite.count !== undefined ? { count: String(suite.count) } : {}),
		...(suite.profile !== undefined ? { profile: suite.profile } : {}),
		...(suite.runtime !== undefined ? { runtime: suite.runtime } : {}),
		...(suite.biometrics === true ? { biometrics: true as const } : {}),
		...(suite.camera !== undefined ? { camera: true as const } : {}),
		...(suite.ports ? { port: suite.ports } : {}),
	};
}

/** The suite's `serve` command and its readiness settings as option values. */
function suiteServeOpts(suite: Suite["config"], cwd: string): Partial<E2eOpts> {
	return {
		...(suite.serve !== undefined ? { serve: suite.serve } : {}),
		...(suite.serveReady !== undefined ? { serveReady: readySpec(suite.serveReady, cwd) } : {}),
		...(suite.serveTimeout !== undefined ? { serveTimeout: suite.serveTimeout } : {}),
	};
}

/** The suite's `app` block as option values. */
function suiteAppOpts(suite: Suite["config"], projectRoot: string | undefined): Partial<E2eOpts> {
	const app = appSwitches(suite.app);
	return {
		...(app.app ? { app: true as const, ...(projectRoot ? { project: projectRoot } : {}) } : {}),
		...(app.installMode !== undefined ? { installMode: app.installMode } : {}),
		...(app.resetKeychain ? { resetKeychain: true as const } : {}),
	};
}

/** The suite's run settings as option values (CLI flags passed explicitly win). */
function suiteOpts(
	{ config: suite, cwd, projectRoot }: Suite,
	opts: E2eOpts,
	passed: ReadonlySet<string>,
	run: RunKind
): E2eOpts {
	const fromSuite: Partial<E2eOpts> = {
		...suiteDeviceOpts(suite),
		...suiteServeOpts(suite, cwd),
		...suiteAppOpts(suite, projectRoot),
	};
	const cli = Object.fromEntries(Object.entries(opts).filter(([key]) => passed.has(key)));
	const { kind: _kind, variant: _variant, ...merged } = { ...opts, ...fromSuite, ...cli };
	return {
		...merged,
		...(run.kind !== undefined ? { kind: run.kind } : {}),
		...(run.variant !== undefined ? { variant: run.variant } : {}),
		...(run.bundleEnv !== undefined ? { bundleEnv: run.bundleEnv } : {}),
	};
}

/**
 * What a run installs and how its Metro is decided:
 * - `kind` / `variant`: the build the devices get (`--dev` / `--kind` > the suite's `app.variant` > its `app.kind` >
 *   `simulator`, the repacked sim build). A suite that installs no app (no `app`, no `--app`) keeps `suite`.
 * - `metro`: `off` (the suite's `metro` block applies only with the dev client), `dev` (the block, else the defaults),
 *   `suite` (as the suite wrote it: a pinned `app.variant`, or a suite with no app to install).
 * - `bundleEnv`: with `metro: "off"` on a kind that embeds the JS, the dropped block's `env`. `EXPO_PUBLIC_*` values are
 *   inlined at bundle time, so without it the build would get `.env*` / the shell's values instead of the suite's.
 */
export type RunKind = {
	kind?: BuildKind;
	variant?: string;
	metro: "off" | "dev" | "suite";
	bundleEnv?: Record<string, string>;
};

/** `kind` with its Metro decision, carrying the suite's `metro.env` into the bundle when Metro is off. */
function kindRun(suite: Suite, kind: BuildKind): RunKind {
	if (kind === "dev") return { kind, metro: "dev" };
	const env = suite.config.metro?.env;
	return env !== undefined && Object.keys(env).length > 0
		? { kind, metro: "off", bundleEnv: env }
		: { kind, metro: "off" };
}

/** The kind a run on physical devices installs when the suite and the command line name none. */
const PHYSICAL_E2E_KIND: BuildKind = "release";

/** `--physical` / `--serial` / `--udid` were given on the command line: they win over the suite's `physical`. */
const cliPhysical = (passed: ReadonlySet<string>): boolean =>
	passed.has("physical") || passed.has("serial") || passed.has("udid");

/** The suite's / a leg's `physical` as the `--physical` / `--serial` / `--udid` values it stands for. */
function physicalOpts(platform: Platform, physical: E2ePhysical | undefined): PhysicalOptionValues {
	if (physical === undefined) return {};
	if (physical === true) return { physical: true };
	return platform === "android" ? { serial: physical.ids } : { udid: physical.ids };
}

/**
 * The physical part of a claim's option values: the command line's `--physical` / `--serial` / `--udid` win, else the
 * leg's `physical`, else the suite's. A phone is never hidden or slimmed, so the resolved headless (config, env) is
 * dropped for it: only an explicit `--headless` reaches the claim, which refuses it.
 */
function legPhysicalOpts(
	run: { platform: Platform; config: E2eSuiteConfig; opts: E2eOpts; passed: ReadonlySet<string>; base: E2eOpts },
	leg?: E2eDeviceLeg
): Partial<E2eOpts> {
	const physical = cliPhysical(run.passed) ? {} : physicalOpts(run.platform, leg?.physical ?? run.config.physical);
	if (!isPhysicalClaim(withNamedPhysical({ ...run.base, ...physical }))) return physical;
	// the suite's count and headless size a simulator run: only flags given here can conflict with a phone
	return {
		...physical,
		headless: run.passed.has("headless") ? run.opts.headless : undefined,
		count: run.passed.has("count") ? run.opts.count : undefined,
	};
}

/** Does the run use physical devices: asked for on the command line, by the suite, or by one of the legs it runs? */
function wantsPhysical(config: E2eSuiteConfig, opts: E2eOpts, passed: ReadonlySet<string>): boolean {
	if (cliPhysical(passed) || config.physical !== undefined) return true;
	const legs = selectLegs(config, opts, passed);
	return legs.success && (legs.data ?? []).some((leg) => leg.physical !== undefined);
}

/** The run's kind from `--dev` / `--kind` / `--variant` and the suite's `app` (see {@link RunKind}). */
export function resolveRunKind(
	suite: Suite,
	opts: E2eOpts,
	passed: ReadonlySet<string>,
	physical = false
): Result<RunKind> {
	const passedKind = passed.has("kind") ? opts.kind : undefined;
	if (opts.dev && passedKind !== undefined) return err("--dev and --kind can't be combined");
	const cliKind = opts.dev ? "dev" : passedKind;
	const app = appSwitches(suite.config.app);
	if (cliKind !== undefined) {
		if (passed.has("variant")) return err("--kind / --dev and --variant can't be combined");
		return ok(kindRun(suite, cliKind));
	}
	if (!app.app && !opts.app) return ok({ metro: "suite" });
	const variant = passed.has("variant") ? opts.variant : app.variant;
	if (variant !== undefined) return ok({ variant, metro: "suite" });
	// a repacked simulator build cannot run on a phone: a physical run installs the release build (a device build on an iPhone)
	return ok(kindRun(suite, app.kind ?? (physical ? PHYSICAL_E2E_KIND : DEFAULT_E2E_KIND)));
}

/** `suite` with its Metro as the run decides: dropped, defaulted or as written. */
function withRunMetro(suite: Suite, run: RunKind): Suite {
	if (run.metro === "suite") return suite;
	const { metro, ...config } = suite.config;
	if (run.metro === "off") return { ...suite, config };
	return { ...suite, config: { ...config, metro: metro ?? e2eMetroSchema.parse({}) } };
}

function onePlatform(affected: Affected): Result<Selection> {
	const [only, ...rest] = affected.selections;
	if (!only || rest.length > 0)
		return err(
			`suite "${affected.suite.name}" runs on ios and android — pass --platform (or set e2e.<suite>.platform)`
		);
	return ok(only);
}

/** `slim` applies to iOS simulators only: true when the suite asks for it and this run is on iOS. */
function slimsDevices(suite: E2eSuiteConfig, platform: Platform): boolean {
	return suite.slim !== undefined && suite.slim !== false && platform === "ios";
}

/** The suite's `slim` as a profile: `true` slims every category, an object keeps its `except` / `keep` running. */
function slimProfile(slim: NonNullable<E2eSuiteConfig["slim"]>): SlimProfile {
	if (typeof slim !== "object") return DEFAULT_SLIM_PROFILE;
	return { except: slim.except ?? [], keep: slim.keep ?? [] };
}

/** The per-device prep a suite asks for (`slim` on iOS, then `setup`); undefined when there is none on this platform. */
function deviceSetup(suite: E2eSuiteConfig, platform: Platform, physical = false): DeviceSetupSpec | undefined {
	// a phone has no simulator daemons to slim; the suite's `setup` command still runs
	const slim = slimsDevices(suite, platform) && !physical;
	if (suite.setup === undefined && !slim) return undefined;
	return {
		...(suite.setup !== undefined ? { command: suite.setup } : {}),
		...(slim && suite.slim !== undefined ? { slim: slimProfile(suite.slim) } : {}),
	};
}

/** `--devices all | default | <profile,…>` → the suite's legs to run (undefined: the suite has none, or `--profile` / `--count` replace them). */
function selectLegs(
	suite: E2eSuiteConfig,
	opts: E2eOpts,
	passed: ReadonlySet<string>
): Result<E2eDeviceLeg[] | undefined> {
	const all = suite.devices;
	if (!all) return opts.devices === undefined ? ok(undefined) : err("--devices needs e2e.<suite>.devices");
	if (passed.has("profile") || passed.has("count")) return ok(undefined);
	const pick = opts.devices ?? "default";
	if (pick === "all") return ok(all);
	if (pick === "default") return ok(all.filter((leg) => leg.default));
	const names = pick
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name.length > 0);
	const unknown = names.find((name) => !all.some((leg) => leg.profile === name));
	if (unknown !== undefined || names.length === 0)
		return err(`--devices: no leg "${unknown ?? pick}" (${all.map((leg) => leg.profile).join(", ")})`);
	return ok(all.filter((leg) => names.includes(leg.profile)));
}

/** The suite's Metro as a run plan: project root, timeouts, and the app to open on each device. */
async function metroPlan(suite: Suite, bundleId: string): Promise<Result<MetroPlan | undefined>> {
	const metro = suite.config.metro;
	if (!metro?.enabled) return ok(undefined);
	const readyTimeoutMs = parseDuration(metro.readyTimeout);
	if (!readyTimeoutMs.success) return err(`metro.readyTimeout: ${readyTimeoutMs.error}`);
	return ok({
		projectRoot: suite.projectRoot ?? suite.cwd,
		env: metro.env ?? {},
		prewarm: metro.prewarm,
		readyTimeoutMs: readyTimeoutMs.data,
		launchArgs: metro.launchArgs,
		...(metro.open ? { bundleId } : {}),
	});
}

/** Write the report (batch dir + `--report`), print it for `--json` / as the last `--json-lines` event. */
async function publish(ctx: CommandContext, deps: BatchDeps, opts: E2eOpts, built: E2eReport): Promise<void> {
	// the published contract: a field the schema lacks fails to compile here
	const report: E2eReportJson = built;
	const text = `${JSON.stringify(report, null, 2)}\n`;
	if (report.batchDir) await deps.writeFile(join(report.batchDir, "e2e-report.json"), text);
	if (opts.report) await deps.writeFile(opts.report, text);
	if (opts.jsonLines) {
		const event: E2eEventJson = { schemaVersion: SCHEMA_VERSIONS["warden.e2e.event"], event: "report", report };
		ctx.out(`${JSON.stringify(event)}\n`);
	} else if (opts.json) emit(ctx, true, report, "");
}

/**
 * Under GitHub Actions: an annotation per failed test on its spec file and line (stdout, or stderr
 * when stdout is JSON; the runner reads both), and the run's table appended to the step summary.
 */
async function publishGithub(ctx: CommandContext, deps: BatchDeps, opts: E2eOpts, report: E2eReport): Promise<void> {
	const github = githubTarget(ctx.env);
	if (!github) return;
	const write = jsonOut(opts) ? ctx.err : (line: string) => ctx.out(`${line}\n`);
	for (const line of annotations(report, github.root)) write(line);
	if (!github.summary) return;
	const before = await deps.readFile(github.summary).catch(() => "");
	await deps.writeFile(github.summary, `${before}${stepSummary(report)}`).catch((error: unknown) => {
		warn(
			ctx,
			`warden e2e: could not write the step summary: ${error instanceof Error ? error.message : String(error)}`
		);
	});
}

/** ` on <device> — log <path> — screenshot <path>` for a spec that ran and failed (empty otherwise). */
function failureDetail(spec: SpecVerdict): string {
	const parts = [
		spec.device ? `on ${spec.device.name} (${spec.device.udid})` : undefined,
		spec.log ? `log ${spec.log}` : undefined,
		spec.screenshot ? `screenshot ${spec.screenshot}` : undefined,
	].filter((part) => part !== undefined);
	return parts.length > 0 ? ` ${parts.join(" — ")}` : "";
}

/** `  ✗ <describe › title> — <first line of the error> — artifacts <dir>` for each test that failed. */
function failedTests(spec: SpecVerdict): string[] {
	return (spec.tests ?? [])
		.filter((t) => t.status === "failed" || t.status === "timed-out")
		.map((t) => {
			const error =
				t.kind === "perf_budget"
					? t.error
							?.split("\n")
							.map((line) => line.trim())
							.join("; ")
					: t.error?.split("\n")[0];
			const parts = [
				t.title.join(" › "),
				error,
				t.artifacts ? `artifacts ${t.artifacts}` : undefined,
				t.perf ? `perf ${t.perf}` : undefined,
			].filter((part) => part !== undefined && part !== "");
			return `  ✗ ${parts.join(" — ")}`;
		});
}

/** Test counts, the error most failures share (usually the root cause) and, on failure, where the evidence is. */
function printTotals(ctx: CommandContext, report: E2eReport): void {
	const { color } = ctx.ui;
	const totals = testTotals(report);
	if (totals.passed + totals.failed + totals.skipped > 0) {
		const failed = totals.failed > 0 ? color.red(`${totals.failed} failed`) : "0 failed";
		ctx.err(`warden e2e: tests ${color.green(`${totals.passed} passed`)} · ${failed} · ${totals.skipped} skipped`);
	}
	const common = commonFailure(report);
	if (common)
		ctx.err(color.red(`warden e2e: ${common.count}/${common.of} failed tests share one error: ${common.message}`));
	if (!report.ok && report.batchDir) ctx.err(`warden e2e: evidence in ${report.batchDir}`);
}

/** stdout is JSON (`--json` or `--json-lines`): no prompts, annotations go to stderr. */
const jsonOut = (opts: E2eOpts): true | undefined => opts.json ?? opts.jsonLines;

/** `--json-lines`: each finished test as one event on stdout. */
function jsonLinesHook(ctx: CommandContext, opts: E2eOpts): { onTest?: (spec: string, result: TestResult) => void } {
	if (!opts.jsonLines) return {};
	return {
		onTest: (id, result) => {
			const event: E2eEventJson = testEvent(id, result);
			ctx.out(`${JSON.stringify(event)}\n`);
		},
	};
}

/** Failed / not-run specs with their failing tests, any `test.only`, then the one-line gate verdict. */
function printVerdict(ctx: CommandContext, report: E2eReport): void {
	const { color } = ctx.ui;
	for (const spec of report.specs.filter((f) => f.verdict !== "passed")) {
		const tag = spec.required ? color.red(spec.verdict) : color.yellow(`${spec.verdict} (optional)`);
		const leg = spec.leg !== undefined ? ` [${spec.leg}]` : "";
		ctx.err(`warden e2e: ${spec.id}${leg} ${tag}${failureDetail(spec)}`);
		for (const line of failedTests(spec)) ctx.err(color.red(line));
	}
	for (const file of report.only ?? []) ctx.err(color.red(`warden e2e: test.only left in ${file}`));
	printTotals(ctx, report);
	const passed = report.specs.filter((f) => f.verdict === "passed").length;
	const line = `warden e2e: ${passed}/${report.specs.length} spec(s) passed — ${report.ok ? "gate passed" : "gate failed"}`;
	if (report.ok) success(ctx, line);
	else {
		ctx.failure?.classify?.("tests_failed");
		reportError(ctx, "e2e", line.replace(/^warden e2e: /, ""));
	}
	if (report.timing) ctx.err(timingLine(report.timing));
}

/** `CI` is set to something other than empty / `0` / `false`. */
const inCi = (env: Record<string, string | undefined>): boolean => !["", "0", "false", undefined].includes(env.CI);

/**
 * Whether a passed gate shuts the devices warden booted down (closing their windows) before their
 * leases are released: the suite's `shutdown`, else yes locally and no under CI (the runner is
 * thrown away, so a shutdown is only time spent; the golden is its own sim, never one of these).
 * `shutdown: "idle"` keeps them booted for the next run (`warden gc` reaps them once idle).
 * `--no-shutdown` always wins.
 */
function shutsDownOnPass(ctx: CommandContext, suite: Suite, opts: E2eOpts, physical: boolean): boolean {
	// a phone is never shut down: with only phones in the run there is nothing to do
	if (!opts.shutdown || physical) return false;
	return (suite.config.shutdown ?? (isCi(ctx.env) ? "idle" : "always")) === "always";
}

/** `--headless` / `--no-headless` > the suite's (else top-level) `headless` > `WARDEN_HEADLESS`; never for a `--host` run, whose windows are the host's. */
function suiteHeadless(ctx: CommandContext, suite: Suite, opts: E2eOpts, passed: ReadonlySet<string>): boolean {
	if (opts.host !== undefined) return false;
	return resolveHeadless({
		flag: passed.has("headless") ? opts.headless : undefined,
		config: suite.headless,
		env: ctx.env,
	});
}

type Plan = { affected: Affected; selection: Selection; specs: SelectedSpec[] };

/** Affected specs for the one platform this run is for (warnings printed, `--explain` shown). */
async function plan(ctx: CommandContext, suiteName: string | undefined, opts: E2eOpts): Promise<Result<Plan>> {
	if (opts.buildOnly && opts.dryRun) return err("--build-only and --dry-run can't be combined");
	const { color } = ctx.ui;
	const affected = await runAffected(ctx, suiteName, opts);
	if (!affected.success) return affected;
	const selection = onePlatform(affected.data);
	if (!selection.success) return selection;
	for (const w of [...affected.data.warnings, ...selection.data.warnings]) warn(ctx, `warden e2e: ${w}`);
	if (opts.explain || opts.dryRun) ctx.err(explain(affected.data, opts.requiredOnly === true, color));
	const specs = selectedSpecs(selection.data, opts.requiredOnly === true);
	if (opts.specs !== undefined && specs.length === 0) return err("--specs matched no spec");
	return ok({ affected: affected.data, selection: selection.data, specs });
}

/** Nothing to run (no affected specs, or `--dry-run`): every selected spec is reported `not-run`. */
async function publishNotRun(
	ctx: CommandContext,
	deps: BatchDeps,
	suite: Suite,
	specs: readonly SelectedSpec[],
	opts: E2eOpts,
	passed: ReadonlySet<string>,
	base: Pick<E2eReport, "suite" | "platform" | "base">,
	headless: boolean
): Promise<void> {
	if (specs.length === 0) success(ctx, "warden e2e: no affected specs — nothing to run");
	const notRun = specs.map((f): SpecVerdict => ({ ...f, verdict: "not-run", attempts: 0 }));
	await publish(ctx, deps, opts, {
		schemaVersion: SCHEMA_VERSIONS["warden.e2e.report"],
		...base,
		isolate: runIsolation(suite.config, opts, passed),
		ok: true,
		headless,
		specs: notRun,
	});
}

/**
 * `warden e2e [suite]`: the specs the change needs (see `warden affected`), run on leased devices
 * like `warden batch`, each `passes` times. Once the gate passes, the devices warden created (or
 * booted) are shut down before their leases are released (`shutdown: "idle"` keeps them booted for
 * the next run), and a failed run always leaves them up. Exit 0 when every
 * required spec passed (optional failures are reported, not fatal), 1 otherwise, 130 when interrupted.
 */
async function e2e(
	ctx: CommandContext,
	deps: BatchDeps,
	suiteName: string | undefined,
	opts: E2eOpts,
	passed: ReadonlySet<string>
): Promise<number> {
	const began = ctx.now();
	const fail = (message: string) => {
		reportError(ctx, "e2e", message);
		return 1;
	};
	const planned = await plan(ctx, suiteName, opts);
	if (!planned.success) return fail(planned.error);
	const { affected, selection, specs } = planned.data;
	const kind = resolveRunKind(affected.suite, opts, passed, wantsPhysical(affected.suite.config, opts, passed));
	if (!kind.success) return fail(kind.error);
	const suite = withRunMetro(affected.suite, kind.data);
	const headless = suiteHeadless(ctx, suite, opts, passed);
	const base = {
		suite: suite.name,
		platform: selection.platform,
		...(affected.base !== undefined ? { base: affected.base } : {}),
	};
	if (specs.length === 0 || opts.dryRun) {
		await publishNotRun(ctx, deps, suite, specs, opts, passed, base, headless);
		return 0;
	}
	const refused = await hostRefusal(suite, selection.platform, opts, passed, kind.data);
	if (refused !== undefined) return fail(refused);
	const run = await preparedRun(ctx, deps, suite, selection.platform, specs, { ...opts, headless }, passed, kind.data);
	if (!run.success) return fail(run.error);
	if (opts.buildOnly) return buildOnly(ctx, deps, base, run.data.args.app, run.data.physical, opts);
	const on = await hostTarget(ctx, selection.platform, opts, run.data, needsMetro(suite, kind.data));
	if (!on.ok) return on.exit;
	const leasable = await leaseTarget(ctx, deps, selection.platform, on, run.data, opts, warmsDevices(suite, opts));
	if (!leasable.ok) return leasable.exit;
	const { shape, plan: jobs, argvOf } = run.data;
	const { args, remote } = leasable;
	const runs = shardRuns(jobs, { argvOf, readFile: deps.readFile });
	const hooks = runHooks(ctx, deps, suite, specs, run.data, runs, selection.platform, opts, remote);
	const argv = jobs.argvs.get(jobs.jobs[0] ?? "") ?? [];
	const session = await runSession(ctx, deps, args, jobs.jobs, argv, hooks);
	const result = await verdicts(specs, session, shape, {
		readFile: deps.readFile,
		ci: inCi(ctx.env),
		attempts: runs.attempts,
	});
	for (const warning of result.warnings) ctx.err(ctx.ui.color.yellow(`warden e2e: ${warning}`));
	const isolate = shape.shardOf === undefined ? "spec" : "device";
	const report = buildReport(base, headless, isolate, session, result, runTiming(began, session, ctx.now()));
	await publish(ctx, deps, opts, report);
	await publishGithub(ctx, deps, opts, report);
	const early = earlyExit(session);
	if (early !== undefined) return early;
	printVerdict(ctx, report);
	return result.ok ? 0 : 1;
}

/** The session's hooks for this run; on a host's devices with no slim, setup or warm-up of anything here. */
function runHooks(
	ctx: CommandContext,
	deps: BatchDeps,
	suite: Suite,
	specs: readonly SelectedSpec[],
	{ shape, spec, physical }: RunPlan & { spec: SpecPlan },
	runs: ShardRuns,
	platform: Platform,
	opts: E2eOpts,
	remote: RemoteRun | undefined
): SessionHooks {
	const hooks = sessionHooks(suite, specs, shape, spec, runs, {
		platform,
		shutdown: shutsDownOnPass(ctx, suite, opts, physical),
		physical,
		...warmHooks(ctx, deps, suite, opts, physical && platform === "ios"),
		...jsonLinesHook(ctx, opts),
	});
	if (remote === undefined) return hooks;
	if (slimsDevices(suite.config, platform)) note(ctx, "warden e2e: slim is not applied on a host's devices");
	return { ...hooks, remote, setup: undefined, warmDrivers: undefined, residentSocket: undefined };
}

/** Where the run's devices are. `replace`: nobody named the host, so the claim may move to another. */
type HostTarget = { ok: true; host?: string; replace?: ReplaceHost | undefined };

const HOST_NEEDS_APP = "--host installs the app on the host's device: set e2e.<suite>.app or pass --app";

const needsMetro = (suite: Suite, kind: RunKind): boolean =>
	kind.metro === "dev" || suite.config.metro?.enabled === true;

/** `--host`: why a host run can't do this one, by its flags and suite alone, before anything is claimed or built. */
async function hostRefusal(
	suite: Suite,
	platform: Platform,
	opts: E2eOpts,
	passed: ReadonlySet<string>,
	kind: RunKind
): Promise<string | undefined> {
	if (opts.host === undefined) return undefined;
	const [{ hostRunRefusal }, { pickedHostRefusal }] = await Promise.all([
		import("../e2e/host-run"),
		import("../hosts/session"),
	]);
	const selected = selectLegs(suite.config, opts, passed);
	const legs = selected.success && (selected.data?.length ?? 0) > 0;
	return (
		hostRunRefusal({ suite, opts, passed, platform, legs }) ??
		pickedHostRefusal(opts.host, { forwards: needsMetro(suite, kind) })
	);
}

/**
 * The host of a run whose plan is ready: what the plan alone rules out is refused first, since `auto` and `cloud` may
 * start a Warden Mac. `host: undefined` = a run on this machine.
 */
async function hostTarget(
	ctx: CommandContext,
	platform: Platform,
	opts: E2eOpts,
	{ args, plan: jobs }: RunPlan,
	metro: boolean
): Promise<HostTarget | { ok: false; exit: number }> {
	if (opts.host === undefined) return { ok: true };
	const refuse = (message: string) => {
		reportError(ctx, "e2e", message);
		return { ok: false as const, exit: 1 };
	};
	const [{ lookupHost }, { hostForCommand, startWaitMs }, { pickedHostRefusal }] = await Promise.all([
		import("../hosts/remote"),
		import("../hosts/acquire-host"),
		import("../hosts/session"),
	]);
	const devices = clampToJobs(args, jobs.jobs.length).flags.request.count;
	const tooMany = pickedHostRefusal(opts.host, { forwards: metro, devices });
	if (tooMany !== undefined) return refuse(tooMany);
	if (args.app === undefined && !metro) return refuse(HOST_NEEDS_APP);
	const waitMs = startWaitMs(opts.wait);
	if (!waitMs.success) return refuse(waitMs.error);
	const host = await hostForCommand(ctx, "e2e", opts.host, platform, { waitMs: waitMs.data });
	if (!host.ok) return { ok: false, exit: host.code };
	if (metro) {
		const record = lookupHost(ctx, host.name);
		const relayed = record.success && record.data.relay !== undefined;
		if (relayed) return refuse(`${host.name} ${(await import("../hosts/tunnel")).RELAY_NO_TUNNEL}`);
		return refuse((await import("../e2e/host-run")).HOST_NO_METRO);
	}
	return { ok: true, host: host.name, replace: host.replace };
}

/**
 * What the session leases: on a host, the run's args with the host side that claims, installs and drives them; else
 * this machine's devices after `leaseArgs`' checks (which look at this machine, so a host run skips them).
 * `hostWarm: false` (`--no-warm`, a suite's `warmDrivers: false`): a host's iOS device is not waited for.
 */
async function leaseTarget(
	ctx: CommandContext,
	deps: BatchDeps,
	platform: Platform,
	{ host, replace }: HostTarget,
	run: RunPlan,
	opts: E2eOpts,
	hostWarm: boolean
): Promise<{ ok: true; args: BatchArgs; remote?: RemoteRun } | { ok: false; exit: number }> {
	if (host === undefined) return leaseArgs(ctx, platform, run, opts);
	const { app } = run.args;
	if (app === undefined) {
		reportError(ctx, "e2e", HOST_NEEDS_APP);
		return { ok: false, exit: 1 };
	}
	const { hostRun, hostRunDeps } = await import("../hosts/session");
	const remote = hostRun(
		{ name: "e2e", host, replace, platform, owner: resolveOwner(ctx), claim: run.hostClaim, app, warm: hostWarm },
		hostRunDeps(deps)
	);
	return { ok: true, args: run.args, remote };
}

/** The claim flags a host claim passes on, from the run's merged flag / suite values. */
function hostClaimOf({ profile, runtime, max, wait }: HostClaimFlags): HostClaimFlags {
	return {
		...(profile !== undefined ? { profile } : {}),
		...(runtime !== undefined ? { runtime } : {}),
		...(max !== undefined ? { max } : {}),
		...(wait !== undefined ? { wait } : {}),
	};
}

/**
 * The checks between the plan and the first lease or build: a pinned runtime must be installed (never swapped for
 * another), and several usable phones are asked about, or refused (`ambiguous_device`, exit 2).
 */
async function leaseArgs(
	ctx: CommandContext,
	platform: Platform,
	run: RunPlan,
	opts: E2eOpts
): Promise<{ ok: true; args: BatchArgs } | { ok: false; exit: number }> {
	const missing = await missingRuntime(ctx, platform, run);
	if (missing !== undefined) {
		reportError(ctx, "e2e", missing);
		return { ok: false, exit: 1 };
	}
	const picked = await pickPhysicalArgs(ctx, resolveOwner(ctx), run.args, {
		prompt: canPrompt(ctx, { json: jsonOut(opts) }),
	});
	if (picked.kind !== "ok") return { ok: false, exit: reportPick(ctx, "e2e", picked) };
	return { ok: true, args: picked.args };
}

/** What `warden e2e --build-only --json` prints: the app the run would install, `null` when the suite installs none. */
export type E2eBuildReport = {
	suite: string;
	platform: Platform;
	app: { path: string; hash: string; source: string } | null;
};

/**
 * `--build-only`: build (or find) the app the run would install into the cache, with the same kind, variant and
 * bundle env, then stop before any device or spec. A CI job runs it as its own step, so the suite's own timeout
 * times the specs, not a cold native build.
 */
async function buildOnly(
	ctx: CommandContext,
	deps: BatchDeps,
	base: { suite: string; platform: Platform },
	app: BatchArgs["app"],
	physical: boolean,
	opts: E2eOpts
): Promise<number> {
	const report = (built: E2eBuildReport["app"]): E2eBuildReport => ({
		suite: base.suite,
		platform: base.platform,
		app: built,
	});
	if (app === undefined) {
		emit(ctx, opts.json === true, report(null), `warden e2e: suite "${base.suite}" installs no app — nothing to build`);
		return 0;
	}
	const build = deps.buildApp ?? buildAppIntoCache;
	const built = await build(ctx, resolveOwner(ctx), base.platform, physical ? { ...app, physical: true } : app);
	if (!built.success) {
		reportError(ctx, "e2e", `build failed: ${built.error}`);
		return 1;
	}
	const { appPath, hash, source } = built.data;
	if (!opts.json) success(ctx, `warden e2e: ${base.platform} app ready (${source}): ${appPath}`);
	else emit(ctx, true, report({ path: appPath, hash, source }), "");
	return 0;
}

/**
 * The exit code of a session that ended before there were verdicts to print, else undefined: interrupted (130), stopped
 * before any spec (a phone's runner would not start: the session already said why, with its own exit code), or no
 * device claimed (a phone that stayed locked, `device_locked`, already reported: exit 2).
 */
function earlyExit(session: SessionResult): number | undefined {
	if (session.code === 130) return 130;
	if (session.error) return session.code;
	return session.code === 2 ? 2 : undefined;
}

/** `e2e-report.json` from the session and its verdicts. */
function buildReport(
	base: Pick<E2eReport, "suite" | "platform" | "base">,
	headless: boolean,
	isolate: E2eIsolation,
	session: SessionResult,
	result: Verdicts,
	timing: E2eTiming | undefined
): E2eReport {
	return {
		schemaVersion: SCHEMA_VERSIONS["warden.e2e.report"],
		...base,
		isolate,
		ok: result.ok,
		headless,
		...(session.batchDir ? { batchDir: session.batchDir } : {}),
		specs: result.specs,
		...(result.only.length > 0 ? { only: result.only } : {}),
		...(session.setups ? { setup: session.setups } : {}),
		...(session.warm && session.warm.length > 0 ? { warm: session.warm } : {}),
		...(session.error ? { error: session.error } : {}),
		...(timing ? { timing } : {}),
	};
}

/** Everything that can be refused before a device is leased: the spec runner and the run's flags (suite settings the platform can't honour are skipped with a note). */
async function preparedRun(
	ctx: CommandContext,
	deps: BatchDeps,
	suite: Suite,
	platform: Platform,
	specs: readonly SelectedSpec[],
	opts: E2eOpts,
	passed: ReadonlySet<string>,
	kind: RunKind
): AsyncResult<RunPlan & { spec: SpecPlan }> {
	if (suite.config.slim && platform !== "ios") note(ctx, `warden e2e: slim is iOS-only; skipped on ${platform}`);
	if (slimsDevices(suite.config, platform) && suite.config.slim !== undefined) {
		const slim = validateProfile(slimProfile(suite.config.slim));
		if (!slim.success) return err(`suite "${suite.name}": slim: ${slim.error}`);
	}
	const spec = await specPlan(ctx, deps, suite, platform, opts, wantsPhysical(suite.config, opts, passed));
	if (!spec.success) return spec;
	const run = await runPlan(ctx, suite, platform, specs, spec.data, opts, passed, kind);
	return run.success ? ok({ ...run.data, spec: spec.data }) : run;
}

/** Whether the run warms its devices: off with a suite's `warmDrivers: false` or `--no-warm`. */
function warmsDevices(suite: Suite, opts: E2eOpts): boolean {
	return suite.config.warmDrivers !== false && opts.warm !== false;
}

/**
 * The socket-helper warm-up: on unless the suite sets `warmDrivers: false` or `--no-warm` is passed. Without
 * it, a helper that is already running for a device still serves that device's jobs (`resident`).
 */
function warmHooks(
	ctx: CommandContext,
	deps: BatchDeps,
	suite: Suite,
	opts: E2eOpts,
	phones: boolean
): { warm: WarmConnect | undefined; resident: ((udid: string) => Promise<string | undefined>) | undefined } {
	// an iPhone's jobs reach the runner host only through the warm step's socket: it is never skipped
	if (!(phones || warmsDevices(suite, opts))) {
		return { warm: undefined, resident: deps.residentSocket?.(ctx) };
	}
	return { warm: deps.warmConnect(ctx), resident: undefined };
}

/** How the batch session runs the suite: per-device setup, spec argv + env per job, live specs (device isolation) and the shutdown rule. */
function sessionHooks(
	suite: Suite,
	specs: readonly SelectedSpec[],
	shape: RunShape,
	spec: SpecPlan,
	runs: ShardRuns,
	o: {
		platform: Platform;
		shutdown: boolean;
		/** every device of the run is a phone/tablet: no simulator setup (slim), and nothing to shut down */
		physical: boolean;
		warm: WarmConnect | undefined;
		resident: ((udid: string) => Promise<string | undefined>) | undefined;
		onTest?: (spec: string, result: TestResult) => void;
	}
): SessionHooks {
	return {
		name: "e2e",
		setup: deviceSetup(suite.config, o.platform, o.physical),
		// batch skips both off iOS
		warmDrivers: o.warm,
		residentSocket: o.resident,
		specs: trackedSpecs(specs, shape),
		...(o.onTest ? { onTest: o.onTest } : {}),
		// a passed gate frees the sims when asked to; a failed one always leaves them up to inspect
		...(o.shutdown ? { shutdownIf: (summary) => exitGate(specs, summary, shape) } : {}),
		argvFor: (_job, run) => runs.argv(run),
		jobEnv: (job) =>
			specEnv({
				...spec.env,
				launchArgs: specLaunchArgs(spec.launch, job.metroUrl),
				out: attemptOut(job.batchDir, job.worker, job.seq, job.pass),
			}),
	};
}

/** The specs whose `results.jsonl` tests are followed live: their spec files, and the shard job that runs them under device isolation. */
function trackedSpecs(specs: readonly SelectedSpec[], shape: RunShape): TrackedSpec[] {
	return specs.map((f) => {
		const job = shape.shardOf?.get(f.id);
		return { id: f.id, path: realPath(f.file), ...(job !== undefined ? { job } : {}) };
	});
}

/**
 * The suite + CLI flags as a batch run: claim flags (one per device leg), Metro, the job timeout, and
 * how its jobs map back to specs. With Metro its port is leased first, so it is `{port}` / `WARDEN_PORT`.
 */
async function runPlan(
	ctx: CommandContext,
	suite: Suite,
	platform: Platform,
	specs: readonly SelectedSpec[],
	spec: SpecPlan,
	opts: E2eOpts,
	passed: ReadonlySet<string>,
	kind: RunKind
): AsyncResult<RunPlan> {
	const { config } = suite;
	const picked = selectLegs(config, opts, passed);
	if (!picked.success) return picked;
	const metro = await metroPlan(suite, spec.env.bundleId);
	if (!metro.success) return metro;
	// --json is the e2e report here, not batch.json
	const { json: _json, jsonLines: _jsonLines, ...fromFlags } = suiteOpts(suite, opts, passed, kind);
	const merged = withPlatformRuntime(ctx, platform, fromFlags, passed);
	const needsApp = appFlagsWithoutApp(suite, merged);
	if (needsApp !== undefined) return err(needsApp);
	const batchOpts = { ...merged, ...(config.metro?.enabled ? { port: [config.metro.port, ...merged.port] } : {}) };
	const slimFlag = passed.has("slim") ? opts.slim : undefined;
	const phoneOpts = (leg?: E2eDeviceLeg) => legPhysicalOpts({ platform, config, opts, passed, base: batchOpts }, leg);
	const legOpts = (leg: E2eDeviceLeg) => ({
		...batchOpts,
		profile: leg.profile,
		count: String(leg.count),
		slim: slimFlag,
		...(suite.slim !== undefined ? { slimConfig: suite.slim } : {}),
		...phoneOpts(leg),
		...(suite.biometrics === true ? { biometrics: true } : {}),
		...(config.camera !== undefined ? { camera: true } : {}),
		...(suite.reclaim !== undefined ? { reclaimConfig: suite.reclaim } : {}),
		golden: suite.golden,
	});
	const [first] = picked.data ?? [];
	const args = parseBatchArgs(
		platform,
		first ? legOpts(first) : { ...batchOpts, ...phoneOpts(), golden: suite.golden },
		ctx.cwd,
		{
			jobs: { kind: "list", jobs: specs.map((f) => f.id) },
			cwd: suite.cwd,
			env: { ...config.env },
		}
	);
	if (!args.success) return args;
	const legs = batchLegs(platform, picked.data ?? [], legOpts);
	if (!legs.success) return legs;
	const claims = claimedFlags(args.data, legs.data);
	const argvOf = (files: readonly string[]) =>
		runnerArgv({ bun: spec.bun, preload: spec.preload, specPaths: files, timeoutMs: spec.env.timeouts.timeoutMs });
	const isolation = runIsolation(config, opts, passed);
	if (isolation === "device" && args.data.passes > 1)
		return err(
			`--passes ${args.data.passes} needs isolate "spec": suite "${suite.name}" sets isolate "device" (one process per device reruns its whole shard)`
		);
	const plan = jobPlan(specs, isolation === "device" ? shardCount(args.data, legs.data) : undefined, argvOf);
	const planned = planOf(
		{ ...args.data, jobs: { kind: "list", jobs: plan.jobs } },
		legs.data,
		config,
		metro.data,
		biggestShard(plan)
	);
	return ok({
		args: planned.args,
		shape: { ...planned.shape, ...(plan.shardOf ? { shardOf: plan.shardOf } : {}) },
		plan,
		argvOf,
		physical: claims.every((flags) => flags.request.physical !== undefined),
		hostClaim: hostClaimOf(merged),
	});
}

/** A suite's `runtime` pins an iOS simulator runtime: skipped with a note on Android. A `--runtime` flag is left for the claim to judge. */
function withPlatformRuntime(
	ctx: CommandContext,
	platform: Platform,
	opts: Omit<E2eOpts, "json" | "jsonLines">,
	passed: ReadonlySet<string>
): Omit<E2eOpts, "json" | "jsonLines"> {
	if (platform === "ios" || opts.runtime === undefined || passed.has("runtime")) return opts;
	note(ctx, `warden e2e: runtime is iOS-only; skipped on ${platform}`);
	const { runtime: _runtime, ...rest } = opts;
	return rest;
}

/** The first pinned iOS runtime that is not installed, as the error to refuse the run with (before any lease or build). */
async function missingRuntime(ctx: CommandContext, platform: Platform, run: RunPlan): Promise<string | undefined> {
	if (platform !== "ios" || run.physical) return undefined;
	for (const runtime of pinnedRuntimes(run.args)) {
		const found = await checkIosRuntime(ctx.exec, runtime);
		if (!found.success) return found.error;
	}
	return undefined;
}

/** The runtimes the run's claims pin (the plain claim's and every leg's), distinct, `latest` left out. */
function pinnedRuntimes(args: BatchArgs): string[] {
	const requests = [args.flags.request, ...(args.legs ?? []).map((leg) => leg.flags.request)];
	const wanted = requests.flatMap((r) => (r.runtime === undefined || r.runtime === "latest" ? [] : [r.runtime]));
	return [...new Set(wanted)];
}

/** The claim of each leg, else the plain claim. */
function claimedFlags(args: BatchArgs, legs: readonly BatchLeg[]): ClaimFlags[] {
	return legs.length > 0 ? legs.map((leg) => leg.flags) : [args.flags];
}

/**
 * The install flags (`--install-mode`, `--reset-keychain`, `--clean`) act on the installed app, so they need the
 * suite to install one: `app` in the suite config or `--app` on the command line. Refused up front, naming the suite.
 */
function appFlagsWithoutApp(suite: Suite, opts: E2eOpts): string | undefined {
	if (opts.app) return undefined;
	const flags = [
		opts.installMode !== undefined ? "--install-mode" : undefined,
		opts.resetKeychain ? "--reset-keychain" : undefined,
		opts.clean ? "--clean" : undefined,
	].filter((flag) => flag !== undefined);
	if (flags.length === 0) return undefined;
	return `${flags.join(" / ")} need an app to install, but suite "${suite.name}" has no \`app\` — set e2e.${suite.name}.app or pass --app`;
}

/** The run's isolation from the suite and the `passes` it runs with: a CLI `--passes` counts too (12-10). */
function runIsolation(config: E2eSuiteConfig, opts: E2eOpts, passed: ReadonlySet<string>): E2eIsolation {
	const passes = passed.has("passes") && /^\d+$/.test(opts.passes) ? Number(opts.passes) : config.passes;
	return suiteIsolation({ ...config, passes });
}

/** Specs in the biggest shard (1 when every spec is its own job). */
function biggestShard(plan: JobPlan): number {
	return Math.max(1, ...[...(plan.shards?.values() ?? [])].map((specs) => specs.length));
}

/** Devices the run asks for: the biggest leg's, or the plain claim's. */
function shardCount(args: BatchArgs, legs: readonly BatchLeg[]): number {
	return Math.max(args.flags.request.count, ...legs.map((leg) => leg.flags.request.count));
}

/** Everything `runSession` needs: the batch run, how its jobs map to specs, and each job's argv. */
type RunPlan = {
	args: BatchArgs;
	shape: RunShape;
	plan: JobPlan;
	/** the `bun test` argv over some spec files */
	argvOf: (files: readonly string[]) => string[];
	/** every device of the run is a physical phone/tablet */
	physical: boolean;
	/** what `--host` passes to the host's claim */
	hostClaim: HostClaimFlags;
};

/** The spec runner, resolved before any device is leased: `bun`, the preload, the app and the spec env. */
export type SpecPlan = {
	bun: string;
	preload: string;
	launch: LaunchPlan;
	env: Omit<SpecEnvOptions, "launchArgs" | "out">;
};

const specDuration = (field: string, value: string | undefined, fallback: string): Result<number> => {
	const ms = parseDuration(value ?? fallback);
	return ms.success ? ms : err(`e2e.spec.${field}: ${ms.error}`);
};

/** A compiled `warden` has no `netproxy.main.ts` on disk: specs start the shaping proxy as `<self> __netproxy`. */
function netproxyEnv(): { netproxyCommand?: string[] } {
	const self = compiledBinary();
	return self === undefined ? {} : { netproxyCommand: [self, NETPROXY_SUBCOMMAND] };
}

/** What `specPlan` needs of `BatchDeps` (`warden ui record stop` resolves the same plan to verify a spec). */
/** `{ helperDir }` when there is a directory to name, else nothing (see `helperDir`). */
const helperDirOf = (dir: string | undefined): { helperDir?: string } => (dir === undefined ? {} : { helperDir: dir });

export type SpecPlanDeps = Pick<BatchDeps, "execPath" | "resolveModule" | "e2eVersion" | "bundledE2e" | "helperDir">;

/** `bun` + preload + bundle id + timeouts of the suite's specs; every failure names what to set or install. */
export async function specPlan(
	ctx: CommandContext,
	deps: SpecPlanDeps,
	suite: Suite,
	platform: Platform,
	opts: Pick<E2eOpts, "perf" | "biometrics" | "a11y" | "keychainAcl"> = {},
	/** the run is on phones: an iPhone's app has the device bundle id (`projects[].ios.device.bundleIdentifier`) */
	physical = false
): AsyncResult<SpecPlan> {
	const bun = findBun(ctx.env, deps.execPath());
	const version = currentBuild().version;
	const preload = await selectPreload({
		cwd: suite.cwd,
		version,
		resolve: deps.resolveModule,
		readVersion: deps.e2eVersion,
		stage: () => deps.bundledE2e(ctx),
	});
	if (!preload.success) return preload;
	const bundleId = await specBundleId(ctx, suite, platform, physical);
	if (!bundleId.success) return bundleId;
	const perf = parsePerfFlag(opts.perf);
	if (!perf.success) return perf;
	const devClientScheme = await specDevClientScheme(ctx, suite, platform);
	const { spec } = suite.config;
	const timeouts = specTimeouts(spec);
	if (!timeouts.success) return timeouts;
	return ok({
		bun,
		preload: preload.data.path,
		launch: {
			metroLaunchArgs: suite.config.metro?.enabled ? suite.config.metro.launchArgs : [],
			launchArgs: spec?.launchArgs ?? [],
		},
		env: {
			platform,
			bundleId: bundleId.data,
			...(devClientScheme === undefined ? {} : { devClientScheme }),
			timeouts: timeouts.data,
			specsDir: resolve(suite.configDir, suite.config.specsDir),
			...helperDirOf(ctx.env.WARDEN_HELPER_DIR ?? deps.helperDir()),
			version,
			bin: selfCommand(),
			...(platform === "ios"
				? { iosRunnerRestart: [...selfCommand(), "__ios-runner-restart", "--udid", "{udid}"] }
				: {}),
			...netproxyEnv(),
			...(perf.data === undefined ? {} : { perf: perf.data }),
			...suiteSpecEnv(suite, platform, opts),
		},
	});
}

/** The suite's spec timeouts (`e2e.spec.timeout` / `actionTimeout` / `assertionTimeout`), each defaulted and parsed. */
function specTimeouts(spec: Suite["config"]["spec"]): Result<SpecPlan["env"]["timeouts"]> {
	const timeoutMs = specDuration("timeout", spec?.timeout, DEFAULT_SPEC_TIMEOUT);
	if (!timeoutMs.success) return timeoutMs;
	const actionTimeoutMs = specDuration("actionTimeout", spec?.actionTimeout, DEFAULT_SPEC_ACTION_TIMEOUT);
	if (!actionTimeoutMs.success) return actionTimeoutMs;
	const assertionTimeoutMs = specDuration("assertionTimeout", spec?.assertionTimeout, DEFAULT_SPEC_ASSERTION_TIMEOUT);
	if (!assertionTimeoutMs.success) return assertionTimeoutMs;
	return ok({
		timeoutMs: timeoutMs.data,
		actionTimeoutMs: actionTimeoutMs.data,
		assertionTimeoutMs: assertionTimeoutMs.data,
	});
}

/** The spec env fields the suite (and `--biometrics` / `--a11y` / `--keychain-acl`) switch on: budgets, conditions, biometrics, a11y, Keychain ACL, camera feeds. */
function suiteSpecEnv(
	suite: Suite,
	platform: Platform,
	opts: Pick<E2eOpts, "biometrics" | "a11y" | "keychainAcl">
): Partial<SpecPlan["env"]> {
	const keychainAcl = opts.keychainAcl ?? suite.keychainAcl;
	return {
		...(suite.perfBudgets === undefined ? {} : { perfBudgets: suite.perfBudgets }),
		...(suite.conditions === undefined ? {} : { conditions: suite.conditions }),
		...(suite.biometrics === true || opts.biometrics === true ? { biometrics: true } : {}),
		...(suite.a11y === undefined ? {} : { a11yAudit: suite.a11y }),
		// the injected library reads hint / actions / order / announcements on iOS: loaded only for a suite that asks (`a11y` key or `--a11y`)
		...(platform === "ios" && (suite.a11y !== undefined || opts.a11y === true) ? { a11y: true } : {}),
		// the shim is an iOS simulator thing: an Android suite sharing a top-level `keychainAcl` gets nothing
		...(platform === "ios" && keychainAcl !== undefined ? { keychainAcl } : {}),
		...(suite.config.camera === undefined
			? {}
			: { cameraFeeds: resolveCameraConfig(suite.config.camera, suite.configDir) }),
	};
}

/** One claim per picked device leg. */
function batchLegs(
	platform: Platform,
	picked: readonly E2eDeviceLeg[],
	legOpts: (leg: E2eDeviceLeg) => ClaimFlagValues & PhysicalOptionValues
): Result<BatchLeg[]> {
	const legs: BatchLeg[] = [];
	for (const leg of picked) {
		const flags = parseClaimFlags(platform, withNamedPhysical(legOpts(leg)));
		if (!flags.success) return flags;
		legs.push({ name: leg.profile, flags: flags.data, env: leg.env ?? {} });
	}
	return ok(legs);
}

/** `specsPerJob` specs share one spec process, and the job timeout (`jobTimeoutMs`, `--job-timeout`) is per spec. */
function planOf(
	args: BatchArgs,
	legs: BatchLeg[],
	config: E2eSuiteConfig,
	metro: MetroPlan | undefined,
	specsPerJob: number
): { args: BatchArgs; shape: RunShape } {
	return {
		args: {
			...args,
			jobTimeoutMs: (args.jobTimeoutMs ?? config.jobTimeoutMs) * specsPerJob,
			...(legs.length > 0 ? { legs } : {}),
			...(metro ? { metro } : {}),
		},
		shape: { legs: legs.length > 0 ? legs.map((leg) => leg.name) : [undefined] },
	};
}

/**
 * `warden e2e [suite] [--base ref] [--platform p] [claim / batch options]`: select → lease → run → gate.
 */
export function createE2eCommand(deps: BatchDeps): Command {
	return defineCommand({
		name: "e2e",
		group: "Run",
		summary: "run the e2e specs a change needs on leased devices; exit 1 if a required spec fails",
		register: (cmd, ctx, done) => {
			withBatchOptions(
				withLeaseOptions(
					withPhysicalOptions(
						withClaimOptions(cmd.argument("[suite]", "e2e.<suite> in warden.config.ts (optional with one suite)"))
					)
				)
			)
				.option("--base <ref>", "compare against merge-base with this ref (default: the suite's base)")
				.option("--platform <platform>", "ios | android (default: the suite's platform)")
				.option("--files <list>", "comma-separated changed files (relative to cwd) instead of git")
				.option("--all", "run every spec of the suite (after include / exclude), skipping the git diff")
				.option("--specs <list>", "run exactly these spec ids / globs (comma-separated), skipping the git diff")
				.option("--required-only", "only run specs with required: true")
				.option("--explain", "print why each spec was selected before running")
				.option("--dry-run", "select and explain, run nothing")
				.option(
					"--build-only",
					"build (or find) the app the run would install into the cache, then stop: no device, no spec (a CI step before the timed run)"
				)
				.option("--report <file>", "also write e2e-report.json here")
				.option(
					"--json-lines",
					"stdout: one JSON event per line, each test as it finishes, then the report (progress stays on stderr)"
				)
				.option("--devices <legs>", "which e2e.<suite>.devices legs run: default | all | <profile,…>")
				.option(
					"--no-shutdown",
					"keep the devices running after the gate passes (default: shut down the ones warden created, kept under CI; suite shutdown)"
				)
				.option(
					"--perf [captures]",
					"profile every attempt (bare: metrics, frames, logs; or --perf=react,js | all); reports land in the attempt's perf/ dir"
				)
				.option(
					"--dev",
					"run on the dev client (kind dev) against a Metro warden starts, not the repacked simulator build"
				)
				.option(
					"--a11y",
					"iOS: launch apps with the injected library so specs can read hints, actions, reading order and announcements (a suite with an `a11y` key does this already)"
				)
				.option(
					"--keychain-acl",
					"iOS simulators: Keychain items with access control prompt for Face ID / passcode on read, like a phone (suite keychainAcl)"
				)
				.option("--no-keychain-acl", "leave the Keychain ACL shim off even when the suite sets keychainAcl")
				.option(
					"--host <name|auto|cloud>",
					"run on another Mac's devices (a host, your organization's runner, `auto`, or `cloud`: a Warden Mac): claim, install and drive there, specs run here"
				)
				.option("--no-warm", "skip pre-warming the iOS socket helper per device (default: on; suite warmDrivers)")
				.addHelpText(
					"after",
					"\nExamples:\n  warden e2e mobile --base origin/main --count 2\n  warden e2e mobile --physical --platform android\n  warden e2e mobile --dev --all\n  warden e2e --dry-run --files src/modules/chat/api.ts"
				)
				.action(async (suite, opts, command) => {
					const passed = new Set(Object.keys(opts).filter((key) => command.getOptionValueSource(key) === "cli"));
					done(await e2e(ctx, deps, suite, opts, passed));
				});
		},
	});
}

export const e2eCommand: Command = createE2eCommand(defaultBatchDeps);
