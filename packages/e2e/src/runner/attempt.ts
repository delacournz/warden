import { readdirSync } from "node:fs";
import { join } from "node:path";
import { conditionsOf } from "../conditions/device-conditions";
import { canReadDeviceLog } from "../devtools/device-log";
import { formatNativeTail } from "../devtools/native-log-tail";
import { isRecoverableLoss } from "../driver/ios/hid-recovery";
import { E2eError } from "../errors";
import { perfStartFor } from "../perf/device-perf";
import { type AttemptBinding, attemptSession, type Session } from "../session";
import { attemptDir, hash6, specIdOf } from "./artifacts";
import { bridgeEvidence } from "./bridge-evidence";
import {
	CAPTURE_TIMEOUT_MS,
	captureDevtoolsArtifacts,
	captureFailure,
	captureHostNativeArtifacts,
	captureNativeArtifacts,
	type FailureCapture,
	nativeTarget,
} from "./failure";
import type { AttemptContext, BaseFixtures } from "./fixtures.types";
import type { TestResult } from "./results";
import { BUN_TIMEOUT_MARGIN_MS, chainOf, hooksFor, type ResolvedUse, resolveUse, type Scope } from "./scope";
import { runStep } from "./step";
import { formatConsoleLine, openTrace, shortName } from "./trace";

/** Longest one hook or fixture teardown may take once the test itself is over. */
export const CLEANUP_TIMEOUT_MS = 10_000;

/** Part of bun's margin the runner never spends after a deadline: the `■` line and the results line still need it. */
export const POST_DEADLINE_RESERVE_MS = 5_000;

/** The runner's own time limits around a test body (see {@link setRunnerTiming}). */
export type RunnerTiming = {
	/** longest one `afterEach` hook or fixture teardown may take ({@link CLEANUP_TIMEOUT_MS}) */
	cleanupTimeoutMs: number;
	/** longest one failure capture call may take (`CAPTURE_TIMEOUT_MS`) */
	captureTimeoutMs: number;
	/** what bun's own per-test timeout adds over warden's deadline (`BUN_TIMEOUT_MARGIN_MS`) */
	bunMarginMs: number;
	/** part of that margin left unspent ({@link POST_DEADLINE_RESERVE_MS}) */
	reserveMs: number;
};

const DEFAULT_TIMING: RunnerTiming = {
	cleanupTimeoutMs: CLEANUP_TIMEOUT_MS,
	captureTimeoutMs: CAPTURE_TIMEOUT_MS,
	bunMarginMs: BUN_TIMEOUT_MARGIN_MS,
	reserveMs: POST_DEADLINE_RESERVE_MS,
};

let timing: RunnerTiming = { ...DEFAULT_TIMING };

export function runnerTiming(): Readonly<RunnerTiming> {
	return timing;
}

/**
 * Test seam: a runner fixture spec shrinks the limits (before it registers its tests) so a slow-cleanup case runs
 * in milliseconds. `undefined` restores the defaults.
 */
export function setRunnerTiming(next: Partial<RunnerTiming> | undefined): void {
	timing = next === undefined ? { ...DEFAULT_TIMING } : { ...timing, ...next };
}

/** One thing to undo after the test; `when` false = nothing to undo, so no step line and no cleanup budget spent. */
type Teardown = { name: string; run: () => Promise<void>; when?: () => boolean };

type Bag = BaseFixtures & Record<string, unknown>;

/** `test.extend` fixture: set up, `use(value)`, and everything after `use` is the teardown. */
export type FixtureSetup = (base: Record<string, unknown>, use: (value: unknown) => Promise<void>) => Promise<void>;
export type FixtureEntry = { name: string; setup: FixtureSetup };

export type AttemptSpec<F extends object> = {
	/** absolute path of the spec file */
	file: string;
	/** describe titles, then the test title */
	title: readonly string[];
	scope: Scope;
	fixtures: readonly FixtureEntry[];
	body: (fixtures: F) => void | Promise<void>;
	/** per-test `timeout` option (beats `test.use`) */
	timeout?: number;
	only: boolean;
	/** no retries left: only a final (or passing) attempt appends to `results.jsonl` */
	final: boolean;
	/** bun's own timeout for this test, fixed when it was registered (default: the resolved timeout + bun's margin) */
	bunTimeoutMs?: number;
};

/** A stand-in that throws a clear `SESSION` error on first use instead of failing at construction. */
function unavailable<T extends object>(name: string): T {
	return new Proxy({} as T, {
		get(_target, prop) {
			if (typeof prop === "symbol" || prop === "then") return undefined;
			throw new E2eError(
				"SESSION",
				`the \`${name}\` fixture is not available: no fixture factory is registered on the session`
			);
		},
	});
}

/** `app`/`device`/`screen`/`platform` from the session's factory (throwing stand-ins when none is registered). */
export async function buildBaseFixtures(
	session: Session,
	signal: AbortSignal,
	use: ResolvedUse
): Promise<BaseFixtures> {
	if (session.fixtures === undefined) {
		return {
			app: unavailable("app"),
			device: unavailable("device"),
			screen: unavailable("screen"),
			platform: session.env.platform,
		};
	}
	return session.fixtures({
		session,
		signal,
		launch: use.launch,
		actionTimeoutMs: use.actionTimeoutMs,
		assertionTimeoutMs: use.assertionTimeoutMs,
		systemAlerts: use.systemAlerts,
	});
}

type StartedFixture = { value: unknown; teardown: () => Promise<void> };

/** Runs `setup` up to its `use(value)` call; `teardown()` resumes it and waits for it to finish. */
async function startFixture(entry: FixtureEntry, bag: Record<string, unknown>): Promise<StartedFixture> {
	let provide: (value: unknown) => void = () => undefined;
	let fail: (error: unknown) => void = () => undefined;
	let release: () => void = () => undefined;
	let used = false;
	const value = new Promise<unknown>((resolve, reject) => {
		provide = resolve;
		fail = reject;
	});
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const finished = entry
		.setup(bag, async (v) => {
			used = true;
			provide(v);
			await released;
		})
		.then(
			() => {
				if (!used) fail(new E2eError("INVALID_ARGUMENT", `fixture \`${entry.name}\` finished without calling use()`));
			},
			(error: unknown) => {
				if (!used) fail(error);
				else throw error;
			}
		);
	// a setup failure surfaces through `value`; a teardown failure through `teardown()`
	finished.catch(() => undefined);
	const resolved = await value;
	return {
		value: resolved,
		teardown: async () => {
			release();
			await finished;
		},
	};
}

/**
 * When the runner must be done with an attempt: bun's own timeout for the test (or the resolved timeout plus bun's
 * margin, if that is sooner) minus the reserve. Failure capture, `afterEach` hooks and fixture teardowns all spend
 * from this one budget, so bun never gives up on a test (and starts the next one) while its cleanup still runs.
 */
export function cleanupDeadline(startedAt: number, timeoutMs: number, bunTimeoutMs: number | undefined): number {
	const t = runnerTiming();
	return startedAt + Math.min(timeoutMs + t.bunMarginMs, bunTimeoutMs ?? Number.POSITIVE_INFINITY) - t.reserveMs;
}

function limited<T>(label: string, ms: number, fn: () => Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new E2eError("TIMEOUT", `${label} timed out after ${ms}ms`)), ms);
	});
	return Promise.race([fn(), timeout]).finally(() => clearTimeout(timer));
}

/** `screenshots/NNN-name.png` files `device.screenshot()` wrote during the attempt, relative to `dir`. */
function listScreenshots(dir: string): string[] {
	try {
		return readdirSync(join(dir, "screenshots")).map((name) => `screenshots/${name}`);
	} catch {
		return [];
	}
}

function errorInfo(error: unknown): NonNullable<TestResult["error"]> {
	if (error instanceof Error) {
		return {
			message: error.message,
			...(error instanceof E2eError ? { code: error.code } : {}),
			...(error.stack !== undefined ? { stack: error.stack } : {}),
		};
	}
	return { message: String(error) };
}

/**
 * One attempt of one test: deadline (`AbortSignal`), fixtures, `beforeEach`, body, then — whatever
 * happened — failure capture, `afterEach`, fixture teardown (reverse order), the `■` line and the
 * `results.jsonl` line. Throws the test's own error so bun marks the test failed.
 */
export async function runAttempt<F extends object>(session: Session, spec: AttemptSpec<F>): Promise<void> {
	if ((await runAttemptOnce(session, spec)) === "again") await runAttemptOnce(session, { ...spec });
}

/**
 * The whole attempt is the unit that is run again after a lost HID connection (see `Session.recoverHid`), not the
 * failed tap: the reboot killed the app and everything the test had set up, so only a fresh `app.open()` and the
 * test from its first line is sound. The first run's failure is printed but not recorded in `results.jsonl`.
 */
async function runAttemptOnce<F extends object>(session: Session, spec: AttemptSpec<F>): Promise<"again" | undefined> {
	const { env } = session;
	const resolved = resolveUse(
		spec.scope,
		{ timeoutMs: env.timeoutMs, actionTimeoutMs: env.actionTimeoutMs, assertionTimeoutMs: env.assertionTimeoutMs },
		spec.timeout
	);
	// a `describe.serial` chain opens the app once, before its `beforeAll` (`runHookAttempt`), never per test
	const use: ResolvedUse = chainOf(spec.scope) === undefined ? resolved : { ...resolved, launch: "none" };
	const startedAt = Date.now();
	const cleanupBy = cleanupDeadline(startedAt, use.timeoutMs, spec.bunTimeoutMs);
	const budget = (): number => cleanupBy - Date.now();
	const device = { udid: env.udid, platform: env.platform };
	const clock = !env.logTimestamps;
	const short = shortName(spec.file);
	const dir = attemptDir(session.out, specIdOf(spec.file, env.specsDir), spec.title, hash6(spec.file, ...spec.title));
	const print = (line: string | undefined): void => {
		if (line !== undefined) session.log(line);
	};

	const files = new Set<string>();
	// what this attempt's fixtures and steps run against: the run context, its cleanup context, then a finished one
	let binding: AttemptBinding | undefined;
	const bridge = bridgeEvidence();
	const trace = openTrace(join(dir, "trace.jsonl"), (event) => {
		files.add("trace.jsonl");
		bridge.observe(event);
		print(formatConsoleLine(event, { clock, short, depth: binding?.context.depth ?? 0 }));
	});
	const controller = new AbortController();
	const ctx: AttemptContext = {
		signal: controller.signal,
		dir,
		short,
		trace,
		depth: 0,
		files,
		softFailures: [],
	};
	binding = { context: ctx, finished: false };
	const bound = attemptSession(session, () => binding ?? { context: ctx, finished: false });

	print(
		formatConsoleLine(
			{ type: "test-start", test: { file: spec.file, title: [...spec.title], startedAt, device } },
			{ clock }
		)
	);
	session.enterAttempt(ctx);

	const teardowns: Teardown[] = [];
	const state: { bag?: Bag } = {};
	let outcome = await raceDeadline(controller, use.timeoutMs, () =>
		setUpAndRun(bound, spec, use, controller.signal, state, teardowns)
	);
	outcome = failIf(outcome, ctx.softFailures.length > 0, () => softFailureError(ctx.softFailures));
	if (outcome.failed) await captureFailureArtifacts(session, ctx, budget, startedAt);

	const cleanupErrors = await runCleanup(session, spec, ctx, state.bag, teardowns, budget, (context) => {
		binding = { context, finished: false };
	});
	const finished = new E2eError("SESSION", "attempt finished");
	if (!controller.signal.aborted) controller.abort(finished);
	// anything of this attempt still running (a body that outlived its deadline, an afterEach past its limit) now
	// fails its next step or driver call instead of acting in the next test
	binding = { context: { ...ctx, signal: AbortSignal.abort(finished), depth: 0 }, finished: true };
	session.leaveAttempt(ctx);
	trace.flush();

	outcome = failIf(outcome, cleanupErrors.length > 0, () => cleanupErrors[0]);

	return concludeAttempt(session, spec, ctx, { startedAt, device, bridge: bridge.summary() }, outcome, print, clock);
}

type BodyOutcome = { failed: boolean; failure: unknown; deadlineHit: boolean };

/** Runs `run` against the test deadline: aborts `controller` when it passes, and reports how the body ended. */
async function raceDeadline(
	controller: AbortController,
	timeoutMs: number,
	run: () => Promise<void>
): Promise<BodyOutcome> {
	let deadlineHit = false;
	const timer = setTimeout(() => {
		deadlineHit = true;
		controller.abort(new E2eError("TIMEOUT", `test timed out after ${timeoutMs}ms`));
	}, timeoutMs);
	const deadline = new Promise<never>((_, reject) => {
		controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
	});
	deadline.catch(() => undefined);
	try {
		await Promise.race([run(), deadline]);
		return { failed: false, failure: undefined, deadlineHit };
	} catch (error) {
		return { failed: true, failure: error, deadlineHit };
	} finally {
		clearTimeout(timer);
	}
}

/** Turns a passing outcome into a failed one with `failure()` when `present`; a failure already there is kept. */
function failIf(outcome: BodyOutcome, present: boolean, failure: () => unknown): BodyOutcome {
	return outcome.failed || !present ? outcome : { ...outcome, failed: true, failure: failure() };
}

/** Writes the result line, recovers from a lost HID connection, records the result and rethrows the test's error. */
async function concludeAttempt<F extends object>(
	session: Session,
	spec: AttemptSpec<F>,
	ctx: AttemptContext,
	run: AttemptRun,
	outcome: BodyOutcome,
	print: (line: string | undefined) => void,
	clock: boolean
): Promise<"again" | undefined> {
	for (const shot of listScreenshots(ctx.dir)) ctx.files.add(shot);
	const result = buildResult(
		spec,
		ctx,
		run,
		outcome.failed ? { failed: true, error: outcome.failure, timedOut: outcome.deadlineHit } : { failed: false }
	);
	print(formatConsoleLine({ type: "test-end", result }, { clock }));
	if (outcome.failed && (await recovered(session, outcome.failure, run.startedAt))) return "again";
	if (!outcome.failed || spec.final) session.results.append(result);

	if (outcome.failed) throw outcome.failure instanceof Error ? outcome.failure : new Error(String(outcome.failure));
	return undefined;
}

/**
 * Whether a failed attempt is worth running again: the device lost its HID connection or runner host and was
 * recovered, or the iOS helper restarted a wedged accessibility service (which quit the app) during it.
 */
async function recovered(session: Session, failure: unknown, startedAt: number): Promise<boolean> {
	if (
		session.recoverHid !== undefined &&
		isRecoverableLoss(failure, session.env.deviceKind) &&
		(await session.recoverHid())
	)
		return true;
	return session.recoverAxWedge !== undefined && (await session.recoverAxWedge(Date.now() - startedAt));
}

/** One error for every `expect.soft` failure of the attempt. */
export function softFailureError(failures: readonly E2eError[]): E2eError {
	if (failures.length === 1 && failures[0] !== undefined) return failures[0];
	const body = failures.map((failure, index) => `${index + 1}) ${failure.message}`).join("\n\n");
	return new E2eError("ASSERTION", `${failures.length} soft assertions failed:\n\n${body}`, failures[0]?.screen);
}

type Outcome = { failed: false } | { failed: true; error: unknown; timedOut: boolean };

/** What `results.jsonl` needs of the attempt beyond its outcome: when, on what, and its bridge fallbacks. */
type AttemptRun = { startedAt: number; device: TestResult["device"]; bridge: TestResult["bridge"] };

/** What a results line names: the spec file, the titles, and whether it was a `.only`. */
type ResultRef = { file: string; title: readonly string[]; only: boolean };

function buildResult(spec: ResultRef, ctx: AttemptContext, run: AttemptRun, outcome: Outcome): TestResult {
	const status: TestResult["status"] = !outcome.failed ? "passed" : outcome.timedOut ? "timed-out" : "failed";
	return {
		file: spec.file,
		title: [...spec.title],
		status,
		durationMs: Date.now() - run.startedAt,
		startedAt: run.startedAt,
		...(spec.only ? { only: true } : {}),
		...(outcome.failed ? { error: errorInfo(outcome.error) } : {}),
		...(ctx.files.size > 0 ? { artifacts: { dir: ctx.dir, files: [...ctx.files].sort() } } : {}),
		...(run.bridge === undefined ? {} : { bridge: run.bridge }),
		device: run.device,
	};
}

/**
 * Base fixtures, the runner's `app.open()` (`launch: "fresh"`), `test.extend` fixtures in definition
 * order, `beforeEach` hooks (outermost first), then the body. Records the bag and each teardown as
 * soon as it exists so cleanup sees a partial setup.
 */
async function setUpAndRun<F extends object>(
	session: Session,
	spec: AttemptSpec<F>,
	use: ResolvedUse,
	signal: AbortSignal,
	state: { bag?: Bag },
	teardowns: Teardown[]
): Promise<void> {
	const base = await buildBaseFixtures(session, signal, use);
	const built: Bag = { ...base };
	state.bag = built;
	const perfNames = session.env.perf;
	if (perfNames !== undefined) {
		const { perf } = base.device;
		await session.step("perf", "perf.start", () => perf.start(perfStartFor(perfNames)));
		// the body may have stopped it (to pass its own budgets); then there is nothing left to end
		teardowns.push({
			name: "perf",
			run: async () => {
				if (perf.active) await perf.stop();
			},
		});
	}
	const conditions = conditionsOf(base.device);
	if (conditions !== undefined) {
		// registered before it is applied, so a half-applied baseline is still put back
		teardowns.push({ name: "conditions", run: () => conditions.teardown(), when: () => conditions.dirty() });
		// a `describe.serial` chain had it applied once, before its launch: applied again here it would hit the running app
		const inChain = chainOf(spec.scope) !== undefined;
		if (conditions.declared && !inChain) {
			await session.step("conditions", "conditions.baseline", () => conditions.applyBaseline());
		}
	}
	if (use.launch === "fresh") await session.step("app", "app.open", () => base.app.open());
	for (const entry of spec.fixtures) {
		const started = await session.step("fixture", entry.name, () => startFixture(entry, built));
		built[entry.name] = started.value;
		teardowns.push({ name: entry.name, run: started.teardown });
	}
	for (const hook of hooksFor(spec.scope, "beforeEach", spec.fixtures)) {
		await session.step("hook", "beforeEach", async () => hook(built));
	}
	// the one unchecked step of `test.extend`: its fixtures are typed `F`, built from the entries above
	await spec.body(built as unknown as F);
}

/** `native.log` and crash reports: read on this machine, or by the host that has the device. */
async function captureNativeEvidence(
	session: Session,
	dir: string,
	budget: () => number,
	startedAt: number
): Promise<FailureCapture[]> {
	const { captureTimeoutMs } = runnerTiming();
	const win = { dir, sinceMs: startedAt };
	if (session.nativeLog !== undefined) {
		const target = nativeTarget(session.env);
		return [await captureNativeArtifacts(target, session.nativeLog, win, captureTimeoutMs, budget)];
	}
	const driver = session.peekDriver();
	if (session.env.hostDriver === undefined || driver === undefined || !canReadDeviceLog(driver)) return [];
	return [await captureHostNativeArtifacts(driver, session.env, win, captureTimeoutMs, budget)];
}

/**
 * `failure.png` + `screen-at-failure.txt` from the already-open driver and `console.jsonl` + `network.jsonl` from the
 * already-attached devtools (never opens either), plus `native.log` and iOS crash reports of the app; problems go
 * to the trace.
 */
async function captureFailureArtifacts(
	session: Session,
	ctx: AttemptContext,
	budget: () => number,
	startedAt: number
): Promise<void> {
	const driver = session.peekDriver();
	const facet = session.peekDevtools();
	const { captureTimeoutMs } = runnerTiming();
	const captures = [
		...(driver === undefined ? [] : [await captureFailure(driver, ctx.dir, captureTimeoutMs, budget)]),
		...(facet === undefined ? [] : [await captureDevtoolsArtifacts(facet, ctx.dir, captureTimeoutMs, budget)]),
		...(await captureNativeEvidence(session, ctx.dir, budget, startedAt)),
	];
	for (const capture of captures) {
		for (const line of formatNativeTail(capture.tail ?? [])) session.log(line);
		for (const file of capture.files) ctx.files.add(file);
		for (const problem of capture.problems) {
			ctx.trace.write({ type: "note", ts: Date.now(), kind: "note", label: `failure capture: ${problem}` });
		}
	}
}

/**
 * `afterEach` hooks (innermost scope first) then fixture teardowns (reverse order), each limited to
 * {@link CLEANUP_TIMEOUT_MS} or what is left of the attempt's budget, whichever is less, and run under a fresh
 * signal: the test's own may already be aborted. Once the budget is spent the rest are skipped, each with a
 * `TIMEOUT` error. Returns every error instead of throwing, so one failing hook never skips the rest.
 */
async function runCleanup<F extends object>(
	session: Session,
	spec: AttemptSpec<F>,
	ctx: AttemptContext,
	built: Bag | undefined,
	teardowns: readonly Teardown[],
	budget: () => number,
	bind: (context: AttemptContext) => void
): Promise<unknown[]> {
	const cleanup = new AbortController();
	const cleanupCtx: AttemptContext = { ...ctx, signal: cleanup.signal, depth: 0 };
	// only this attempt's own slot: bun may already have started the next test
	session.enterAttempt(cleanupCtx, ctx);
	bind(cleanupCtx);
	const step = <T>(kind: string, label: string, fn: () => Promise<T>): Promise<T> =>
		runStep(cleanupCtx, kind, label, fn);
	const errors: unknown[] = [];
	const attempt = async (label: string, fn: () => Promise<void>): Promise<void> => {
		try {
			const left = budget();
			if (left <= 0) throw new E2eError("TIMEOUT", `${label} skipped: the cleanup budget after the test is used up`);
			await limited(label, Math.min(timing.cleanupTimeoutMs, left), fn);
		} catch (error) {
			errors.push(error);
		}
	};
	if (built !== undefined) {
		for (const hook of hooksFor(spec.scope, "afterEach", spec.fixtures)) {
			await attempt("afterEach", () => step("hook", "afterEach", async () => hook(built)));
		}
	}
	for (const fixture of [...teardowns].reverse()) {
		if (fixture.when?.() === false) continue;
		await attempt(`fixture ${fixture.name} teardown`, () => step("fixture", `${fixture.name} teardown`, fixture.run));
	}
	cleanup.abort(new E2eError("SESSION", "attempt finished"));
	session.leaveAttempt(cleanupCtx);
	return errors;
}

/**
 * A `describe.serial` test that is not run because `cause` failed earlier in its chain: a `skipped` results line
 * (code `SKIPPED`), the `■` line, then the error, so bun does not count a test that never ran as passed.
 */
export function skipInChain(session: Session, test: ResultRef, cause: readonly string[]): never {
	const error = new E2eError(
		"SKIPPED",
		`not run: "${cause.join(" > ")}" failed earlier in this describe.serial group, which shares one app state`
	);
	recordSkipped(session, test, error);
	throw error;
}

/**
 * Writes the `skipped` results line (and console line) for a test that does not run: one a `describe.serial` failure
 * stopped, or one skipped when collected (`test.skip`, `skipIf`, `platforms`, `requires`), which bun never calls.
 */
export function recordSkipped(session: Session, test: ResultRef, error: E2eError): void {
	const { env } = session;
	const startedAt = Date.now();
	const result: TestResult = {
		file: test.file,
		title: [...test.title],
		status: "skipped",
		durationMs: 0,
		startedAt,
		...(test.only ? { only: true } : {}),
		error: errorInfo(error),
		device: { udid: env.udid, platform: env.platform },
	};
	session.log(formatConsoleLine({ type: "test-end", result }, { clock: !env.logTimestamps }) ?? "");
	session.results.append(result);
}

/** What `runHookAttempt` runs: a `beforeAll` / `afterAll` hook, or a serial chain's one `app.open()`. */
export type HookSpec = {
	/** absolute path of the spec file */
	file: string;
	/** the scope's describe titles, then `kind` */
	title: readonly string[];
	scope: Scope;
	/** `beforeAll`, `afterAll` or `launch`: the step label, and what a kept fixture's error names */
	kind: string;
	run: (fixtures: BaseFixtures) => void | Promise<void>;
};

/**
 * One `beforeAll` / `afterAll` as an attempt of its own: the scope's deadline (`test.use({ timeout })` or the env),
 * fixtures bound to it, its steps in `trace.jsonl` under `<out>/<spec>/<describe>-<kind>-<hash6>/`, and on failure
 * the same capture as a test plus one `failed` / `timed-out` results line titled `[...describe, kind]` (bun never
 * runs the group's tests then, so that line is the only record). A passing hook writes no results line. Fixtures
 * the hook keeps past its end fail with `SESSION`: every test gets its own.
 */
export async function runHookAttempt(session: Session, spec: HookSpec): Promise<void> {
	const { env } = session;
	const resolved = resolveUse(spec.scope, {
		timeoutMs: env.timeoutMs,
		actionTimeoutMs: env.actionTimeoutMs,
		assertionTimeoutMs: env.assertionTimeoutMs,
	});
	const use: ResolvedUse = { ...resolved, launch: "none" };
	const startedAt = Date.now();
	const cleanupBy = cleanupDeadline(startedAt, use.timeoutMs, env.timeoutMs + timing.bunMarginMs);
	const budget = (): number => cleanupBy - Date.now();
	const device = { udid: env.udid, platform: env.platform };
	const clock = !env.logTimestamps;
	const short = shortName(spec.file);
	const dir = attemptDir(session.out, specIdOf(spec.file, env.specsDir), spec.title, hash6(spec.file, ...spec.title));
	const print = (line: string | undefined): void => {
		if (line !== undefined) session.log(line);
	};
	const files = new Set<string>();
	let binding: AttemptBinding | undefined;
	const bridge = bridgeEvidence();
	const trace = openTrace(join(dir, "trace.jsonl"), (event) => {
		files.add("trace.jsonl");
		bridge.observe(event);
		print(formatConsoleLine(event, { clock, short, depth: binding?.context.depth ?? 0 }));
	});
	const controller = new AbortController();
	const ctx: AttemptContext = { signal: controller.signal, dir, short, trace, depth: 0, files, softFailures: [] };
	binding = { context: ctx, finished: false };
	const bound = attemptSession(session, () => binding ?? { context: ctx, finished: false });
	session.enterAttempt(ctx);

	let outcome = await raceDeadline(controller, use.timeoutMs, async () => {
		const fixtures = await buildBaseFixtures(bound, controller.signal, use);
		await bound.step("hook", spec.kind, async () => spec.run(fixtures));
	});
	outcome = failIf(outcome, ctx.softFailures.length > 0, () => softFailureError(ctx.softFailures));
	if (outcome.failed) await captureFailureArtifacts(session, ctx, budget, startedAt);

	const finished = new E2eError(
		"SESSION",
		`${spec.kind} finished: the fixtures it was given work only inside it; use the test's own fixtures in a test`
	);
	if (!controller.signal.aborted) controller.abort(finished);
	binding = { context: { ...ctx, signal: AbortSignal.abort(finished), depth: 0 }, finished: true };
	session.leaveAttempt(ctx);
	trace.flush();
	if (!outcome.failed) return;

	for (const shot of listScreenshots(dir)) files.add(shot);
	const result = buildResult(
		{ file: spec.file, title: spec.title, only: false },
		ctx,
		{ startedAt, device, bridge: bridge.summary() },
		{ failed: true, error: outcome.failure, timedOut: outcome.deadlineHit }
	);
	print(formatConsoleLine({ type: "test-end", result }, { clock }));
	session.results.append(result);
	throw outcome.failure instanceof Error ? outcome.failure : new Error(String(outcome.failure));
}
