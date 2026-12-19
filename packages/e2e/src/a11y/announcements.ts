import type { Result } from "@delacour/warden-types/result";
import { type A11yEventsRead, canReadA11yEvents } from "../driver/a11y-events";
import type { Driver, DriverError } from "../driver/driver.types";
import { driverError } from "../driver/errors";
import type { A11yEvent, A11yPoliteness } from "./a11y.types";

/** The event kinds that say something: what the announcement matchers and counts look at. */
export type AnnouncingKind = "announcement" | "live-region";

/** Narrows which announcing events match: one kind, and/or one politeness (an event without politeness never matches one). */
export type AnnouncementFilter = { kind?: AnnouncingKind; politeness?: A11yPoliteness };

export type WaitForAnnouncementOptions = AnnouncementFilter & {
	timeoutMs?: number;
	/** cursor from an earlier read: only events after it count (default: from the start) */
	since?: number;
	pollMs?: number;
	/** injected clock and sleep (tests) */
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
};

export const ANNOUNCEMENT_TIMEOUT_MS = 5_000;
export const ANNOUNCEMENT_POLL_MS = 100;

export type AnnouncementMatch = { event: A11yEvent; cursor: number };

const ANNOUNCING: ReadonlySet<A11yEvent["kind"]> = new Set(["announcement", "live-region"]);

/** How many of the events seen a failure carries (the newest). */
const SEEN_KEPT = 50;

export function isAnnouncing(event: A11yEvent): boolean {
	return ANNOUNCING.has(event.kind) && event.text !== undefined;
}

/** An announcing event whose text contains `match` (string) or matches it (RegExp), and that passes `filter`. */
export function matchesAnnouncement(
	event: A11yEvent,
	match: string | RegExp,
	filter: AnnouncementFilter = {}
): boolean {
	if (!isAnnouncing(event) || event.text === undefined) return false;
	if (filter.kind !== undefined && event.kind !== filter.kind) return false;
	if (filter.politeness !== undefined && event.politeness !== filter.politeness) return false;
	if (typeof match === "string") return event.text.includes(match);
	match.lastIndex = 0;
	return match.test(event.text);
}

const filterOf = (opts: AnnouncementFilter): AnnouncementFilter => ({
	...(opts.kind === undefined ? {} : { kind: opts.kind }),
	...(opts.politeness === undefined ? {} : { politeness: opts.politeness }),
});

function withDefaults(opts: WaitForAnnouncementOptions) {
	return {
		now: opts.now ?? Date.now,
		sleep: opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
		timeoutMs: opts.timeoutMs ?? ANNOUNCEMENT_TIMEOUT_MS,
		pollMs: opts.pollMs ?? ANNOUNCEMENT_POLL_MS,
	};
}

/**
 * Poll the driver's a11y events until an announcement or live-region change whose text contains `match` (string) or
 * matches it (RegExp) arrives. `E_UNSUPPORTED` when the driver cannot read events, `E_TIMEOUT` (with the texts seen)
 * when nothing matched in time. The returned `cursor` is where the next wait should start.
 */
export async function waitForAnnouncement(
	driver: Driver,
	match: string | RegExp,
	opts: WaitForAnnouncementOptions = {}
): Promise<Result<AnnouncementMatch, DriverError>> {
	if (!canReadA11yEvents(driver)) {
		return {
			success: false,
			error: driverError("E_UNSUPPORTED", "this driver cannot read announcements (no a11yEvents capability)"),
		};
	}
	const { now, sleep, timeoutMs, pollMs } = withDefaults(opts);
	const deadline = now() + timeoutMs;
	const filter = filterOf(opts);
	let cursor = opts.since;
	const seen: string[] = [];
	const events: A11yEvent[] = [];
	for (;;) {
		const read = await driver.a11yEvents(cursor);
		if (!read.success) return read;
		cursor = read.data.cursor;
		const hit = read.data.events.find((event) => matchesAnnouncement(event, match, filter));
		if (hit) return { success: true, data: { event: hit, cursor: read.data.cursor } };
		seen.push(...read.data.events.flatMap((event) => (event.text === undefined ? [] : [event.text])));
		events.push(...read.data.events.filter(isAnnouncing));
		if (now() >= deadline) {
			return {
				success: false,
				error: driverError("E_TIMEOUT", `no announcement matched ${String(match)} within ${timeoutMs} ms`, {
					detail: { seen: seen.slice(-10), events: events.slice(-SEEN_KEPT), cursor },
				}),
			};
		}
		await sleep(pollMs);
	}
}

export const ANNOUNCEMENT_WINDOW_MS = 1_500;

export type CountAnnouncementsOptions = WaitForAnnouncementOptions & {
	/**
	 * quiet wait: the count is final once this long passes with no new match (default 1500). Only matches reset it, so
	 * a chatty app's other events (iOS layout changes) never hold it open.
	 */
	windowMs?: number;
	/** the count asked for: the wait goes on (up to `timeoutMs`) until at least this many arrived, and stops as soon as more did */
	expected?: number;
};

export type AnnouncementCount = {
	count: number;
	/** the events that matched, oldest first */
	matched: A11yEvent[];
	/** every announcement and live-region change seen (the newest 50), matched or not: failure evidence */
	events: A11yEvent[];
	cursor: number;
	/** false when matches kept coming until the hard stop (`timeoutMs + windowMs`): the count may still grow */
	settled: boolean;
	/** the Android ring overwrote events this read never saw: the count may be short */
	lost?: boolean;
};

/**
 * Counts the announcements / live-region changes matching `match` (and the filter) after `since`. Waits up to
 * `timeoutMs` for `expected` of them, then until `windowMs` passes with no new match, so a passing count is final.
 * More than `expected` returns at once. A hard stop at `timeoutMs + windowMs` returns `settled: false`.
 */
export async function countAnnouncements(
	driver: Driver,
	match: string | RegExp,
	opts: CountAnnouncementsOptions = {}
): Promise<Result<AnnouncementCount, DriverError>> {
	if (!canReadA11yEvents(driver)) {
		return {
			success: false,
			error: driverError("E_UNSUPPORTED", "this driver cannot read announcements (no a11yEvents capability)"),
		};
	}
	const { now, sleep, timeoutMs, pollMs } = withDefaults(opts);
	const tally = new Tally(
		match,
		filterOf(opts),
		now(),
		timeoutMs,
		opts.windowMs ?? ANNOUNCEMENT_WINDOW_MS,
		opts.expected
	);
	let cursor = opts.since;
	for (;;) {
		const read = await driver.a11yEvents(cursor);
		if (!read.success) return read;
		cursor = read.data.cursor;
		const verdict = tally.add(read.data, now());
		if (verdict !== "wait") return { success: true, data: tally.result(cursor, verdict === "settled") };
		await sleep(pollMs);
	}
}

/** The running count of {@link countAnnouncements}: what matched, what was seen, and when to stop. */
class Tally {
	private readonly matched: A11yEvent[] = [];
	private readonly events: A11yEvent[] = [];
	private lastMatch: number;
	private lost = false;
	private readonly deadline: number;

	constructor(
		private readonly match: string | RegExp,
		private readonly filter: AnnouncementFilter,
		start: number,
		timeoutMs: number,
		private readonly windowMs: number,
		private readonly expected: number | undefined
	) {
		this.lastMatch = start;
		this.deadline = start + timeoutMs;
	}

	/** Takes one read made at `t`; `settled` / `stopped` (hard stop at deadline + window) end the wait. */
	add(read: A11yEventsRead, t: number): "wait" | "settled" | "stopped" {
		if (read.lost === true) this.lost = true;
		for (const event of read.events.filter(isAnnouncing)) {
			this.events.push(event);
			if (!matchesAnnouncement(event, this.match, this.filter)) continue;
			this.matched.push(event);
			this.lastMatch = t;
		}
		const { expected } = this;
		if (expected !== undefined && this.matched.length > expected) return "settled";
		const enough = expected === undefined || this.matched.length >= expected || t >= this.deadline;
		if (enough && t - this.lastMatch >= this.windowMs) return "settled";
		return t >= this.deadline + this.windowMs ? "stopped" : "wait";
	}

	result(cursor: number, settled: boolean): AnnouncementCount {
		return {
			count: this.matched.length,
			matched: this.matched,
			events: this.events.slice(-SEEN_KEPT),
			cursor,
			settled,
			...(this.lost ? { lost: true } : {}),
		};
	}
}
