import type { A11yAuditOptions, A11yEvent, A11yIssue } from "../a11y/a11y.types";
import type { A11yTarget } from "../a11y/a11y-target";
import { ANNOUNCEMENT_WINDOW_MS, type AnnouncementCount, type AnnouncementFilter } from "../a11y/announcements";
import { failing, formatIssues } from "../a11y/audit";
import type { DeviceA11yAuditOptions } from "../device-a11y";
import { toE2eError } from "../driver/unwrap";
import { E2eError } from "../errors";
import type { TextMatch } from "../screen/text";
import type { AssertionContext } from "./matchers";

export type AnnouncedOptions = {
	/** how long to wait for the announcement (default: the assertion timeout); `.not` waits this long for none */
	timeoutMs?: number;
	/** same as `timeoutMs`, spelled as the other matchers do */
	timeout?: number;
	/** cursor from `device.announcements()`: only what came after it counts (default: everything the device kept) */
	since?: number;
	/** only this kind matches: `announcement` (iOS announcements, Android `TYPE_ANNOUNCEMENT`) or `live-region` */
	kind?: AnnouncementFilter["kind"];
	/** only this politeness matches (iOS announcements, Android live regions; others carry none and never match one) */
	politeness?: AnnouncementFilter["politeness"];
};

export type AnnouncedTimesOptions = AnnouncedOptions & {
	/** quiet wait after the last match before the count is final (default 1500 ms) */
	windowMs?: number;
};

const ANNOUNCED_KEYS = ["timeoutMs", "timeout", "since", "kind", "politeness"] as const;
const TIMES_KEYS = [...ANNOUNCED_KEYS, "windowMs"] as const;
const KINDS: ReadonlySet<unknown> = new Set(["announcement", "live-region"]);
const POLITENESS: ReadonlySet<unknown> = new Set(["polite", "assertive"]);

function checkAnnouncedOptions(matcher: string, options: AnnouncedTimesOptions, keys: readonly string[]): void {
	for (const key of Object.keys(options)) {
		if (!keys.includes(key)) {
			throw new E2eError("INVALID_ARGUMENT", `${matcher} does not take "${key}"; it takes ${keys.join(", ")}`);
		}
	}
	checkMillis(matcher, "timeoutMs", options.timeoutMs);
	checkMillis(matcher, "timeout", options.timeout);
	checkMillis(matcher, "windowMs", options.windowMs);
	if (options.kind !== undefined && !KINDS.has(options.kind)) {
		throw new E2eError("INVALID_ARGUMENT", `${matcher}: "kind" must be "announcement" or "live-region"`);
	}
	if (options.politeness !== undefined && !POLITENESS.has(options.politeness)) {
		throw new E2eError("INVALID_ARGUMENT", `${matcher}: "politeness" must be "polite" or "assertive"`);
	}
}

const filterOf = (options: AnnouncedOptions): AnnouncementFilter => ({
	...(options.kind === undefined ? {} : { kind: options.kind }),
	...(options.politeness === undefined ? {} : { politeness: options.politeness }),
});

/** `matching "Saved" (live-region, polite)`: the match plus the filter, for a failure's Expected line. */
function describeMatch(expected: TextMatch, options: AnnouncedOptions): string {
	const filter = [options.kind, options.politeness].filter((v) => v !== undefined);
	return `matching ${show(expected)}${filter.length === 0 ? "" : ` (${filter.join(", ")})`}`;
}

/** One line per event seen: kind, politeness (`-` when none), text and device time. */
export function formatAnnouncementEvents(events: readonly A11yEvent[]): string {
	if (events.length === 0) return "  (no announcements)";
	return events
		.map((e) => `  ${e.kind}  ${e.politeness ?? "-"}  ${JSON.stringify(e.text ?? "")}  at ${e.at}`)
		.join("\n");
}

const KEYBOARD_POLL_MS = 100;

export type PassA11yAuditOptions = DeviceA11yAuditOptions;

function show(match: TextMatch): string {
	return typeof match === "string" ? JSON.stringify(match) : String(match);
}

function checkMillis(matcher: string, key: string, value: unknown): void {
	if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
		throw new E2eError("INVALID_ARGUMENT", `${matcher}: "${key}" must be a non-negative number of milliseconds`);
	}
}

/** The failure of `toHaveAnnounced` when nothing matched: the texts and every announcing event seen. */
function timedOut(
	call: string,
	expected: TextMatch,
	options: AnnouncedOptions,
	timeoutMs: number,
	raw: unknown
): string[] {
	const detail = raw as { seen?: string[]; events?: A11yEvent[] } | undefined;
	const seen = detail?.seen ?? [];
	return [
		`expect(device).${call}`,
		`Expected: an announcement ${describeMatch(expected, options)} within ${timeoutMs} ms`,
		`Received: ${seen.length === 0 ? "(no announcements)" : seen.map((text) => JSON.stringify(text)).join(", ")}`,
		"Seen:",
		formatAnnouncementEvents(detail?.events ?? []),
	];
}

type CountAsked = {
	call: string;
	expected: TextMatch;
	times: number;
	options: AnnouncedOptions;
	negate: boolean;
	timeoutMs: number;
	windowMs: number;
};

/** The failure of `toHaveAnnouncedTimes` / `Once`: the count, why it may not be final, and every event seen. */
function miscounted(asked: CountAsked, counted: AnnouncementCount): string[] {
	const { call, expected, times, options, negate, timeoutMs, windowMs } = asked;
	const plural = times === 1 ? "announcement" : "announcements";
	const caveats = [
		...(counted.lost === true
			? [
					options.since === undefined
						? "the Android event ring lost events this read never saw: the count may be short; pass `since` from `device.announcements()` taken just before the trigger"
						: "the Android event ring lost events this read never saw: the count may be short",
				]
			: []),
		...(counted.settled ? [] : [`matches were still arriving after ${timeoutMs + windowMs} ms: the count may grow`]),
	];
	return [
		`expect(device)${negate ? ".not" : ""}.${call}`,
		`Expected: ${negate ? "not " : ""}${times} ${plural} ${describeMatch(expected, options)} (quiet window ${windowMs} ms)`,
		`Received: ${counted.count}${caveats.length === 0 ? "" : ` (${caveats.join("; ")})`}`,
		"Seen:",
		formatAnnouncementEvents(counted.events),
	];
}

/**
 * The matchers of `expect(device)` / `expect(screen)`: `toPassA11yAudit`, `toHaveAnnounced`, `toHaveAnnouncedTimes` /
 * `toHaveAnnouncedOnce` and `toHaveKeyboard`. A failure carries the
 * issue table or the announcements seen, and the screen as text with the `--a11y` columns (`screen-at-failure.txt`).
 */
export class DeviceAssertions {
	constructor(
		private readonly target: A11yTarget,
		private readonly context: AssertionContext
	) {}

	get not(): DeviceAssertions {
		return new DeviceAssertions(this.target, { ...this.context, negate: !this.context.negate });
	}

	/**
	 * The screen as it is now has no issue at `minSeverity` (default `error`) or worse, from warden's rules and the
	 * platform's own audit. Takes the options of `device.a11yAudit` (suite `a11y` config applies); runs once, so settle
	 * first. Warnings (target size, platform guidelines) are reported only with `{ minSeverity: "warning" }`.
	 */
	async toPassA11yAudit(options: PassA11yAuditOptions = {}): Promise<void> {
		const call = `toPassA11yAudit(${Object.keys(options).length === 0 ? "" : JSON.stringify(options)})`;
		return this.run(call, async () => {
			const result = await this.target.audit(options as A11yAuditOptions);
			const min = options.minSeverity ?? "error";
			const bad: A11yIssue[] = failing(result, min);
			const passes = bad.length === 0;
			if (passes !== this.context.negate) return;
			const table = formatIssues(result, min);
			const lines = [
				`expect(device)${this.context.negate ? ".not" : ""}.${call}`,
				`Expected: ${this.context.negate ? "at least one" : "no"} ${min}${min === "error" ? "" : " or worse"} accessibility issue`,
				`Received: ${table}`,
			];
			throw await this.failure(lines);
		});
	}

	/**
	 * An announcement or live-region change whose text contains the string or matches the RegExp (and is of `kind` /
	 * `politeness` when given) arrived (`.not`: none did within the timeout).
	 */
	async toHaveAnnounced(expected: TextMatch, options: AnnouncedOptions = {}): Promise<void> {
		checkAnnouncedOptions("toHaveAnnounced", options, ANNOUNCED_KEYS);
		const timeoutMs = options.timeoutMs ?? options.timeout ?? this.target.assertionTimeout();
		const call = `toHaveAnnounced(${show(expected)})`;
		return this.run(call, async () => {
			const waited = await this.target.waitForAnnouncement(expected, {
				timeoutMs,
				...filterOf(options),
				...(options.since === undefined ? {} : { since: options.since }),
			});
			const { negate } = this.context;
			if (waited.success) {
				if (!negate) return;
				throw await this.failure([
					`expect(device).not.${call}`,
					`Expected: no announcement ${describeMatch(expected, options)}`,
					`Received: ${JSON.stringify(waited.data.event.text ?? "")}`,
					formatAnnouncementEvents([waited.data.event]),
				]);
			}
			if (waited.error.code !== "E_TIMEOUT") throw toE2eError(waited.error, "read announcements");
			if (negate) return;
			throw await this.failure(timedOut(call, expected, options, timeoutMs, waited.error.detail));
		});
	}

	/**
	 * Exactly `times` announcements / live-region changes matching the text (and `kind` / `politeness`) arrived after
	 * `since`. Waits up to the timeout for that many, then `windowMs` (default 1500) with no new match, so the count is
	 * final. `.not`: any other count. A failure lists every event seen with kind, politeness and time.
	 */
	async toHaveAnnouncedTimes(expected: TextMatch, times: number, options: AnnouncedTimesOptions = {}): Promise<void> {
		return this.announcedTimes(`toHaveAnnouncedTimes(${show(expected)}, ${times})`, expected, times, options);
	}

	/** `toHaveAnnouncedTimes(match, 1, options)`: announced once, never twice. */
	async toHaveAnnouncedOnce(expected: TextMatch, options: AnnouncedTimesOptions = {}): Promise<void> {
		return this.announcedTimes(`toHaveAnnouncedOnce(${show(expected)})`, expected, 1, options);
	}

	private async announcedTimes(
		call: string,
		expected: TextMatch,
		times: number,
		options: AnnouncedTimesOptions
	): Promise<void> {
		const name = call.slice(0, call.indexOf("("));
		if (!Number.isInteger(times) || times < 0) {
			throw new E2eError("INVALID_ARGUMENT", `${name}: the count must be a whole number >= 0, got ${times}`);
		}
		checkAnnouncedOptions(name, options, TIMES_KEYS);
		const timeoutMs = options.timeoutMs ?? options.timeout ?? this.target.assertionTimeout();
		const windowMs = options.windowMs ?? ANNOUNCEMENT_WINDOW_MS;
		return this.run(call, async () => {
			const counted = await this.target.countAnnouncements(expected, {
				timeoutMs,
				windowMs,
				expected: times,
				...filterOf(options),
				...(options.since === undefined ? {} : { since: options.since }),
			});
			if (!counted.success) throw toE2eError(counted.error, "read announcements");
			const { count, lost, settled } = counted.data;
			const { negate } = this.context;
			// a lost read proves neither way, so it fails `.not` too
			const holds = count === times && settled;
			if (lost !== true && holds !== negate) return;
			throw await this.failure(
				miscounted({ call, expected, times, options, negate, timeoutMs, windowMs }, counted.data)
			);
		});
	}

	/**
	 * The on-screen keyboard is up (`.not`: it is gone), read from the accessibility tree. Polls until it holds or
	 * `timeout` (default: the assertion timeout) passes. Under `hardware` mode the keyboard never shows.
	 */
	async toHaveKeyboard(options: { timeout?: number } = {}): Promise<void> {
		for (const key of Object.keys(options)) {
			if (key !== "timeout")
				throw new E2eError("INVALID_ARGUMENT", `toHaveKeyboard does not take "${key}"; it takes timeout`);
		}
		checkMillis("toHaveKeyboard", "timeout", options.timeout);
		const timeoutMs = options.timeout ?? this.target.assertionTimeout();
		const want = !this.context.negate;
		return this.run("toHaveKeyboard()", async () => {
			const deadline = Date.now() + timeoutMs;
			let visible = await this.target.keyboardVisible();
			while (visible !== want && Date.now() < deadline) {
				await new Promise<void>((resolve) => setTimeout(resolve, KEYBOARD_POLL_MS));
				visible = await this.target.keyboardVisible();
			}
			if (visible === want) return;
			throw await this.failure([
				`expect(device)${this.context.negate ? ".not" : ""}.toHaveKeyboard()`,
				`Expected: ${want ? "a keyboard on screen" : "no keyboard on screen"} within ${timeoutMs} ms`,
				`Received: ${visible ? "a keyboard on screen" : "no keyboard on screen"}`,
			]);
		});
	}

	private async failure(lines: readonly string[]): Promise<E2eError> {
		const screen = await this.target.a11yScreen();
		const head = lines.join("\n");
		return new E2eError("ASSERTION", screen === undefined ? head : `${head}\n\n${screen}`, screen);
	}

	private async run(call: string, body: () => Promise<void>): Promise<void> {
		try {
			await this.target.step(`expect device.${call}`, body);
		} catch (error) {
			if (this.context.soft !== undefined && error instanceof E2eError && error.code !== "TIMEOUT") {
				this.context.soft(error);
				return;
			}
			throw error;
		}
	}
}
