import type { A11yAuditResult, A11yEvent, Announcement } from "@delacour/warden-e2e/a11y/a11y.types";
import {
	ANNOUNCEMENT_TIMEOUT_MS,
	countAnnouncements,
	isAnnouncing,
	type WaitForAnnouncementOptions,
	waitForAnnouncement,
} from "@delacour/warden-e2e/a11y/announcements";
import { failing, formatIssues } from "@delacour/warden-e2e/a11y/audit";
import { readingOrder } from "@delacour/warden-e2e/a11y/order";
import { announce } from "@delacour/warden-e2e/a11y/speech";
import { auditSnapshot } from "@delacour/warden-e2e/device-a11y";
import { type A11yEventsRead, canReadA11yEvents, type ReadsA11yEvents } from "@delacour/warden-e2e/driver/a11y-events";
import { canReadA11y } from "@delacour/warden-e2e/driver/a11y-read";
import type { Driver, DriverError, Element, Snapshot } from "@delacour/warden-e2e/driver/driver.types";
import { canDriveScreenReader, type DrivesScreenReader } from "@delacour/warden-e2e/driver/screen-reader";
import { indexSnapshot } from "@delacour/warden-e2e/screen/nodes";
import { ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { processOnSignal } from "../lease-session";
import {
	type AnnouncementFlags,
	type AnnouncementFlagValues,
	type AnnouncementWait,
	type FocusStep,
	parseAnnouncementFlags,
	parseAuditFlags,
	parseCursor,
	parseFocusStep,
} from "./a11y-parse";
import { deviceInfo, recordOf } from "./conditions";
import type { UiDevice } from "./device";
import { driverUiError, type UiDeps } from "./driver";
import { type UiError, type UiSuccess, uiError } from "./output";
import { runUi, type UiOptionValues, type UiRunEnv } from "./run";
import { parseTextSizeArg } from "./settings-parse";
import { readLastSnapshot, readState } from "./state";
import { findInFresh, parseTarget, pickBySelector, resolveTarget, type Target } from "./target";

/** Flags of the read-side `warden ui a11y` verbs (`audit`, `order`, `speak`, `announcements`, `focus`, `spoken`). */
export type A11yVerbOptions = UiOptionValues &
	AnnouncementFlagValues & {
		rule?: string[];
		ignore?: string[];
		minSeverity?: string;
		native?: boolean;
		since?: string;
		textSize?: string;
	};

export const A11Y_VERBS = ["audit", "order", "speak", "announcements", "focus", "spoken"] as const;
export type A11yVerb = (typeof A11Y_VERBS)[number];

export const isA11yVerb = (action: string): action is A11yVerb => (A11Y_VERBS as readonly string[]).includes(action);

const OPEN_WITH_A11Y = "warden ui open <bundle> --relaunch --a11y";
const TALKBACK_HINT =
	"TalkBack drives only on an Android emulator: `warden ui a11y set --screen-reader` turns it on (see references/a11y.md)";

const fail = (error: UiError): { success: false; error: UiError } => ({ success: false, error });

const usage = (message: string, hint?: string): { success: false; error: UiError } => ({
	success: false,
	error: uiError("usage", message, hint === undefined ? {} : { hint }),
});

/** A driver failure as a `warden ui` error; `E_UNSUPPORTED` is `unsupported` (exit 1) with the way to make it work. */
function a11yDriverError(error: DriverError, hint: string): UiError {
	if (error.code === "E_UNSUPPORTED") return uiError("unsupported", `${error.code}: ${error.message}`, { hint });
	return driverUiError(error);
}

type A11yRead = {
	snapshot: Snapshot;
	/** `read`: the iOS injected library's facts are merged in · `missing`: iOS app launched without it · `native`: Android's snapshot has them */
	facts: "read" | "missing" | "native";
};

/** A snapshot with the screen-reader facts merged in where the platform needs a second read (iOS inject). */
async function readA11ySnapshot(driver: Driver): Promise<Result<A11yRead, UiError>> {
	const taken = await driver.snapshot();
	if (!taken.success) return fail(driverUiError(taken.error));
	if (!canReadA11y(driver)) return ok({ snapshot: taken.data, facts: "native" });
	const read = await driver.readA11y(taken.data);
	if (read.success) return ok({ snapshot: read.data, facts: "read" });
	if (read.error.code === "E_UNSUPPORTED") return ok({ snapshot: taken.data, facts: "missing" });
	return fail(driverUiError(read.error));
}

const MISSING_FACTS = `hint, actions and iOS reading order not read: the app was launched without the injected library (\`${OPEN_WITH_A11Y}\`)`;

const factWarnings = (read: A11yRead): string[] => (read.facts === "missing" ? [MISSING_FACTS] : []);

// ---------- audit ----------

function auditText(result: A11yAuditResult, failed: number, minSeverity: string): string {
	const verdict =
		failed === 0 ? `ok: no issues at or above ${minSeverity}` : `FAIL: ${failed} at or above ${minSeverity}`;
	return `${formatIssues(result, "warning")}\n${verdict}`;
}

/**
 * `warden ui a11y audit [--rule <id>]… [--ignore <rule[:identifier]>]… [--min-severity error|warning] [--no-native]
 * [--text-size <size>]`: warden's rules over the screen, plus the platform's own audit (XCUITest on iOS, ATF on
 * Android) unless `--no-native`. Exit 1 (the result still prints) when an issue is at or above `--min-severity`
 * (default `error`); a native engine that cannot run is a `skipped` line, never a failure.
 */
async function audit(
	ctx: CommandContext,
	device: UiDevice,
	env: UiRunEnv,
	opts: A11yVerbOptions
): Promise<Result<UiSuccess, UiError>> {
	const flags = parseAuditFlags(opts);
	if (!flags.success) return usage(flags.error);
	const size = opts.textSize === undefined ? undefined : parseTextSizeArg(opts.textSize);
	if (size !== undefined && !size.success) return usage(size.error);
	const textSize = size?.success ? size.data : recordOf(ctx, device.lease.id, "a11y")?.value.textSize;
	const driver = await env.driver();
	if (!driver.success) return driver;
	const read = await readA11ySnapshot(driver.data);
	if (!read.success) return read;
	const bundleId = readState(ctx, device.udid).app;
	const result = await auditSnapshot(driver.data, read.data.snapshot, {
		...(flags.data.rules === undefined ? {} : { rules: flags.data.rules }),
		ignore: flags.data.ignore,
		minSeverity: flags.data.minSeverity,
		...(textSize === undefined ? {} : { textSize }),
		...(opts.native === false ? { native: false } : {}),
		...(bundleId === undefined ? {} : { bundleId }),
	});
	const bad = failing(result, flags.data.minSeverity);
	const warnings = [...factWarnings(read.data), ...result.skipped.map((s) => `${s.source} audit skipped: ${s.reason}`)];
	return ok({
		device: deviceInfo(device),
		result: {
			action: "a11y-audit",
			passed: bad.length === 0,
			minSeverity: flags.data.minSeverity,
			failing: bad.length,
			checked: result.checked,
			sources: result.sources,
			ran: result.ran,
			skipped: result.skipped,
			issues: result.issues,
		},
		text: auditText(result, bad.length, flags.data.minSeverity),
		...(warnings.length > 0 ? { warnings } : {}),
		...(bad.length > 0 ? { exit: 1 as const } : {}),
	});
}

// ---------- order / speak ----------

const stop = (a: Announcement, n: number): string => `${String(n).padStart(2)}  ${a.text}`;

/** `warden ui a11y order`: the SIMULATED reading order of the screen, one stop per line. */
async function order(device: UiDevice, env: UiRunEnv): Promise<Result<UiSuccess, UiError>> {
	const driver = await env.driver();
	if (!driver.success) return driver;
	const read = await readA11ySnapshot(driver.data);
	if (!read.success) return read;
	const stops = readingOrder(read.data.snapshot, device.platform);
	const warnings = factWarnings(read.data);
	return ok({
		device: deviceInfo(device),
		result: { action: "a11y-order", simulated: true, count: stops.length, order: stops },
		text: [
			`reading order (simulated, ${stops.length} stops; not what ${device.platform === "ios" ? "VoiceOver" : "TalkBack"} says)`,
			...stops.map((a, i) => stop(a, i + 1)),
		].join("\n"),
		...(warnings.length > 0 ? { warnings } : {}),
	});
}

/** Resolves an `@eN` ref against the last snapshot, then re-finds it in a fresh a11y read. */
async function locateRef(
	ctx: CommandContext,
	device: UiDevice,
	driver: Driver,
	target: Extract<Target, { kind: "ref" }>
): Promise<Result<{ element: Element; read: A11yRead }, UiError>> {
	const resolved = await resolveTarget(target, {
		lastSnapshot: readLastSnapshot(ctx, device.udid),
		now: ctx.now(),
		verify: false,
		driver,
	});
	if (!resolved.success) return resolved;
	const wanted = resolved.data.element;
	const read = await readA11ySnapshot(driver);
	if (!read.success) return read;
	const fresh = indexSnapshot(read.data.snapshot);
	const was = resolved.data.snapshot ? indexSnapshot(resolved.data.snapshot).byId.get(wanted?.id ?? "") : undefined;
	const now = was ? findInFresh(was, fresh) : undefined;
	const element = now?.element ?? wanted;
	return element === undefined
		? fail(uiError("stale_ref", `${target.ref} is no longer on screen`))
		: ok({ element, read: read.data });
}

/** The element a locator (`@eN`, `id=… label=…`) names, taken from a snapshot that carries the a11y facts. */
async function locate(
	ctx: CommandContext,
	device: UiDevice,
	driver: Driver,
	words: readonly string[]
): Promise<Result<{ element: Element; read: A11yRead }, UiError>> {
	const target = parseTarget(words.join(" "));
	if (!target.success) return target;
	if (target.data.kind === "point") return usage("a11y speak takes a locator (@eN or a selector), not coordinates");
	if (target.data.kind === "ref") return locateRef(ctx, device, driver, target.data);
	const read = await readA11ySnapshot(driver);
	if (!read.success) return read;
	const picked = pickBySelector(indexSnapshot(read.data.snapshot), target.data.selector);
	return picked.success ? ok({ element: picked.data.element, read: read.data }) : picked;
}

/** `warden ui a11y speak <locator>`: what the screen reader would say for one element (SIMULATED). */
async function speak(
	ctx: CommandContext,
	device: UiDevice,
	env: UiRunEnv,
	words: readonly string[]
): Promise<Result<UiSuccess, UiError>> {
	if (words.length === 0) return usage("a11y speak needs a locator", "@eN | id=… label=… text=… role=…");
	const driver = await env.driver();
	if (!driver.success) return driver;
	const found = await locate(ctx, device, driver.data, words);
	if (!found.success) return found;
	const said = announce(found.data.element, device.platform);
	const warnings = factWarnings(found.data.read);
	return ok({
		device: deviceInfo(device),
		result: { action: "a11y-speak", simulated: true, announcement: said },
		text: `${said.text}  (simulated)`,
		...(warnings.length > 0 ? { warnings } : {}),
	});
}

// ---------- announcements / spoken / focus ----------

/** How often `a11y announcements --follow` reads new events. */
const FOLLOW_POLL_MS = 250;

/** One event as `a11y announcements` prints it in JSON: text and politeness only when the event has them. */
type ShownEvent = Pick<A11yEvent, "kind" | "at" | "source"> & Partial<Pick<A11yEvent, "text" | "politeness">>;

const shown = (e: A11yEvent): ShownEvent => ({
	kind: e.kind,
	...(e.text === undefined ? {} : { text: e.text }),
	at: e.at,
	source: e.source,
	...(e.politeness === undefined ? {} : { politeness: e.politeness }),
});

/** `announcement  polite  "Saved"  at 1797…`: kind, politeness (`-` when none), text when there is one, device time. */
const eventLine = (e: A11yEvent): string =>
	`${e.kind}  ${e.politeness ?? "-"}${e.text === undefined ? "" : `  ${JSON.stringify(e.text)}`}  at ${e.at}`;

/** The events `--kind` / `--all` list: announcing kinds only with text (as always), screen/layout changes as they are. */
const listed = (events: readonly A11yEvent[], flags: AnnouncementFlags): A11yEvent[] =>
	events.filter(
		(e) => flags.kinds.has(e.kind) && (isAnnouncing(e) || (e.kind !== "announcement" && e.kind !== "live-region"))
	);

const NO_INJECT_HINT = `launch the app with the injected library first: \`${OPEN_WITH_A11Y}\``;

type WaitCall = {
	device: UiDevice;
	driver: Driver;
	wait: AnnouncementWait;
	/** clock, timeout, since and kind, as `waitForAnnouncement` / `countAnnouncements` take them */
	common: WaitForAnnouncementOptions;
};

/** `--wait --times n`: a final count (`countAnnouncements`); exit 1 unless exactly n matched, settled and nothing lost. */
async function countFor(call: WaitCall, times: number): Promise<Result<UiSuccess, UiError>> {
	const label = String(call.wait.match);
	const counted = await countAnnouncements(call.driver, call.wait.match, { ...call.common, expected: times });
	if (!counted.success) return fail(a11yDriverError(counted.error, NO_INJECT_HINT));
	const { count, matched: hits, events, cursor, settled, lost } = counted.data;
	const matched = count === times && settled && lost !== true;
	const caveats = [
		...(lost === true
			? [
					call.common.since === undefined
						? "the event buffer overwrote events this wait never read: the count may be short; pass --since <cursor> from a read just before the trigger"
						: "the event buffer overwrote events this wait never read: the count may be short",
				]
			: []),
		...(settled ? [] : ["matches were still arriving when the wait stopped: the count may grow"]),
	];
	return ok({
		device: deviceInfo(call.device),
		result: {
			action: "a11y-announcements",
			wait: label,
			matched,
			count,
			times,
			events: hits.map(shown),
			seen: events.map(shown),
			cursor,
			...(lost === true ? { lost: true } : {}),
		},
		text: [
			...events.map(eventLine),
			`${matched ? "ok" : "FAIL"}: ${count} matched, expected ${times} (${label})`,
			`cursor ${cursor}`,
		].join("\n"),
		...(caveats.length > 0 ? { warnings: caveats } : {}),
		...(matched ? {} : { exit: 1 as const }),
	});
}

/** `--wait`: one match (`waitForAnnouncement`) or, with `--times`, a final count. Exit 1 on a miss. */
async function waitFor(
	ctx: CommandContext,
	device: UiDevice,
	env: UiRunEnv,
	driver: Driver,
	wait: AnnouncementWait,
	since: number | undefined
): Promise<Result<UiSuccess, UiError>> {
	const common: WaitForAnnouncementOptions = {
		now: ctx.now,
		sleep: env.deps.sleep,
		timeoutMs: wait.withinMs,
		...(since === undefined ? {} : { since }),
		...(wait.kind === undefined ? {} : { kind: wait.kind }),
	};
	if (wait.times !== undefined) return countFor({ device, driver, wait, common }, wait.times);
	const label = String(wait.match);
	const waited = await waitForAnnouncement(driver, wait.match, common);
	if (waited.success) {
		return ok({
			device: deviceInfo(device),
			result: {
				action: "a11y-announcements",
				wait: label,
				matched: true,
				events: [shown(waited.data.event)],
				cursor: waited.data.cursor,
			},
			text: [eventLine(waited.data.event), `ok: matched ${label}`, `cursor ${waited.data.cursor}`].join("\n"),
		});
	}
	if (waited.error.code !== "E_TIMEOUT") return fail(a11yDriverError(waited.error, NO_INJECT_HINT));
	const detail = waited.error.detail as { events?: A11yEvent[]; cursor?: number } | undefined;
	const seen = detail?.events ?? [];
	const cursor = detail?.cursor ?? since ?? 0;
	return ok({
		device: deviceInfo(device),
		result: { action: "a11y-announcements", wait: label, matched: false, events: [], seen: seen.map(shown), cursor },
		text: [
			...seen.map(eventLine),
			`FAIL: nothing matched ${label} within ${wait.withinMs} ms`,
			`cursor ${cursor}`,
		].join("\n"),
		exit: 1,
	});
}

/** Ctrl-C / SIGTERM call `abort`; the returned function stops listening. */
function onInterrupt(abort: () => void): () => void {
	const offInt = processOnSignal("SIGINT", abort);
	const offTerm = processOnSignal("SIGTERM", abort);
	return () => {
		offInt();
		offTerm();
	};
}

/** One `--follow` read printed: a text line or a JSON object per listed event; returns how many. */
function printEvents(ctx: CommandContext, read: A11yEventsRead, flags: AnnouncementFlags, json: boolean): number {
	if (read.lost === true) ctx.err("warden: the event buffer overwrote events you had not read");
	const events = listed(read.events, flags);
	for (const e of events) ctx.out(json ? JSON.stringify(shown(e)) : eventLine(e));
	return events.length;
}

/** `--follow`: prints each new event (text line, or one JSON object per line) until Ctrl-C, then the cursor. */
async function follow(
	ctx: CommandContext,
	device: UiDevice,
	env: UiRunEnv,
	driver: Driver & ReadsA11yEvents,
	flags: AnnouncementFlags,
	since: number | undefined,
	json: boolean
): Promise<Result<UiSuccess, UiError>> {
	let stopped = false;
	const release = (env.deps.interrupt ?? onInterrupt)(() => {
		stopped = true;
	});
	let cursor = since;
	let printed = 0;
	try {
		for (;;) {
			const read = await driver.a11yEvents(cursor);
			if (!read.success) return fail(a11yDriverError(read.error, NO_INJECT_HINT));
			cursor = read.data.cursor;
			printed += printEvents(ctx, read.data, flags, json);
			if (stopped) break;
			await env.deps.sleep(FOLLOW_POLL_MS);
			if (stopped) break;
		}
	} finally {
		release();
	}
	return ok({
		device: deviceInfo(device),
		result: { action: "a11y-announcements", followed: printed, cursor: cursor ?? 0 },
		text: `cursor ${cursor ?? 0}`,
	});
}

/**
 * `warden ui a11y announcements [--since <cursor>] [--kind k,…|--all] [--wait <text|/re/> [--times n] [--within ms]
 * [--kind k]] [--follow]`: announcements and live-region changes (with politeness), oldest first; `--all` / `--kind`
 * add the text-less screen / layout changes. `--wait` exits 1 on no match or a count mismatch; `--follow` streams.
 */
async function announcements(
	ctx: CommandContext,
	device: UiDevice,
	env: UiRunEnv,
	opts: A11yVerbOptions
): Promise<Result<UiSuccess, UiError>> {
	const since = parseCursor(opts.since);
	if (!since.success) return usage(since.error);
	const flags = parseAnnouncementFlags(opts, ANNOUNCEMENT_TIMEOUT_MS);
	if (!flags.success) return usage(flags.error);
	const driver = await env.driver();
	if (!driver.success) return driver;
	const reader = driver.data;
	if (!canReadA11yEvents(reader)) {
		return fail(uiError("unsupported", "this driver cannot read announcements (no a11yEvents capability)"));
	}
	if (flags.data.wait !== undefined) return waitFor(ctx, device, env, reader, flags.data.wait, since.data);
	if (flags.data.follow) return follow(ctx, device, env, reader, flags.data, since.data, opts.json === true);
	const read = await reader.a11yEvents(since.data);
	if (!read.success) return fail(a11yDriverError(read.error, NO_INJECT_HINT));
	const said = listed(read.data.events, flags.data).map(shown);
	return ok({
		device: deviceInfo(device),
		result: {
			action: "a11y-announcements",
			announcements: said,
			cursor: read.data.cursor,
			...(read.data.lost ? { lost: true } : {}),
		},
		text: [...listed(read.data.events, flags.data).map(eventLine), `cursor ${read.data.cursor}`].join("\n"),
		...(read.data.lost ? { warnings: ["the event buffer overwrote announcements you had not read"] } : {}),
	});
}

/** `warden ui a11y spoken [--since <cursor>]`: what TalkBack said, from its log when verbose else composed (simulated). */
async function spoken(device: UiDevice, env: UiRunEnv, opts: A11yVerbOptions): Promise<Result<UiSuccess, UiError>> {
	const since = parseCursor(opts.since);
	if (!since.success) return usage(since.error);
	const driver = await env.driver();
	if (!driver.success) return driver;
	if (!canDriveScreenReader(driver.data))
		return fail(uiError("unsupported", "no real screen reader on this device", { hint: TALKBACK_HINT }));
	const read = await driver.data.screenReaderSpoken(since.data);
	if (!read.success) return fail(a11yDriverError(read.error, TALKBACK_HINT));
	return ok({
		device: deviceInfo(device),
		result: { action: "a11y-spoken", lines: read.data.lines, cursor: read.data.cursor },
		text: [...read.data.lines.map((l) => `${l.text}  (${l.source})`), `cursor ${read.data.cursor}`].join("\n"),
	});
}

function focusText(step: FocusStep, said: Announcement | undefined): string {
	if (said !== undefined) return `${said.text}  (simulated)`;
	return step === "status" ? "no element holds screen-reader focus" : "end of screen (no further element)";
}

type DeviceInfo = ReturnType<typeof deviceInfo>;

/** `a11y focus activate`: taps the element holding screen-reader focus. */
async function focusActivate(reader: DrivesScreenReader, info: DeviceInfo): Promise<Result<UiSuccess, UiError>> {
	const done = await reader.screenReaderActivate();
	if (!done.success) return fail(a11yDriverError(done.error, TALKBACK_HINT));
	return ok({
		device: info,
		result: { action: "a11y-focus", step: "activate", activated: true },
		text: "activated the focused element",
	});
}

/** `a11y focus status`: the screen-reader state plus the focused element. */
async function focusStatus(
	reader: DrivesScreenReader,
	info: DeviceInfo,
	said: Announcement | undefined
): Promise<Result<UiSuccess, UiError>> {
	const state = await reader.screenReaderState();
	if (!state.success) return fail(a11yDriverError(state.error, TALKBACK_HINT));
	return ok({
		device: info,
		result: { action: "a11y-focus", step: "status", screenReader: state.data, focused: said ?? null },
		text: `screen reader ${state.data.mode === "off" ? "off" : `${state.data.mode} (${state.data.engine})`}\n${focusText("status", said)}`,
	});
}

/** `warden ui a11y focus next|prev|activate|status`: TalkBack's accessibility focus, driven like a user's swipes. */
async function focus(device: UiDevice, env: UiRunEnv, words: readonly string[]): Promise<Result<UiSuccess, UiError>> {
	const step = parseFocusStep(words[0]);
	if (!step.success) return usage(step.error, "next | prev | activate | status");
	const driver = await env.driver();
	if (!driver.success) return driver;
	const reader = driver.data;
	if (!canDriveScreenReader(reader))
		return fail(uiError("unsupported", "no real screen reader on this device", { hint: TALKBACK_HINT }));
	const info = deviceInfo(device);
	if (step.data === "activate") return focusActivate(reader, info);
	const moved =
		step.data === "next"
			? await reader.screenReaderNext()
			: step.data === "prev"
				? await reader.screenReaderPrev()
				: await reader.screenReaderFocused();
	if (!moved.success) return fail(a11yDriverError(moved.error, TALKBACK_HINT));
	const said = moved.data === undefined ? undefined : announce(moved.data, device.platform);
	if (step.data !== "status") {
		return ok({
			device: info,
			result: { action: "a11y-focus", step: step.data, focused: said ?? null },
			text: focusText(step.data, said),
		});
	}
	return focusStatus(reader, info, said);
}

/** The read-side verbs of `warden ui a11y …`. `set`, `reset` and `status` are `settings.ts`'s. */
export function uiA11yVerb(
	ctx: CommandContext,
	deps: UiDeps,
	verb: A11yVerb,
	rest: readonly string[],
	opts: A11yVerbOptions
): Promise<number> {
	const command = verb === "focus" ? `a11y focus ${rest[0] ?? ""}`.trim() : `a11y ${verb}`;
	return runUi(ctx, deps, command, opts, async (device, env) => {
		switch (verb) {
			case "audit":
				return audit(ctx, device, env, opts);
			case "order":
				return order(device, env);
			case "speak":
				return speak(ctx, device, env, rest);
			case "announcements":
				return announcements(ctx, device, env, opts);
			case "spoken":
				return spoken(device, env, opts);
			case "focus":
				return focus(device, env, rest);
		}
	});
}
