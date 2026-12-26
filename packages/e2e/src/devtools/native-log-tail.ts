/** Console tail of a native log: the last few lines worth reading next to a failure. */

export const TAIL_LINES = 20;
const MAX_MESSAGE = 200;
const COMPOSE_FAILURE = "<compose failure";

type Entry = { sortKey: string; severe: boolean; text: string };

/**
 * `line` as printed: at most {@link MAX_MESSAGE} characters of it. With `match` (lower case) past that, the part around
 * the match follows the line's start, so a searched line shows what was searched for.
 */
export function shortenLine(line: string, match?: string): string {
	if (line.length <= MAX_MESSAGE) return line;
	const at = match ? line.toLowerCase().indexOf(match) : -1;
	if (match === undefined || at + match.length <= MAX_MESSAGE) return `${line.slice(0, MAX_MESSAGE)}…`;
	const half = MAX_MESSAGE / 2;
	const from = Math.max(at - half / 2, half);
	const around = line.slice(from, from + half);
	return `${line.slice(0, half)}…${around}${from + half < line.length ? "…" : ""}`;
}

/** Severe entries first (most recent), then the most recent rest up to the cap, in time order. */
function pick(entries: Entry[]): string[] {
	const ordered = [...entries].sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
	const severe = ordered.filter((e) => e.severe).slice(-TAIL_LINES);
	const rest = ordered.filter((e) => !e.severe).slice(-(TAIL_LINES - severe.length));
	return [...severe, ...rest]
		.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0))
		.map((e) => shortenLine(e.text));
}

type IosEvent = {
	eventType?: string;
	messageType?: string;
	subsystem?: string;
	category?: string;
	timestamp?: string;
	eventMessage?: string;
};

function parseIos(text: string): IosEvent[] {
	const events: IosEvent[] = [];
	for (const line of text.split("\n")) {
		if (!line.startsWith("{")) continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (typeof parsed === "object" && parsed !== null) events.push(parsed as IosEvent);
		} catch {
			// a truncated first line of a tailed log
		}
	}
	return events;
}

function iosEntries(ndjson: string): Entry[] {
	const entries: Entry[] = [];
	for (const event of parseIos(ndjson)) {
		const message = event.eventMessage;
		if (event.eventType !== "logEvent" || !message || message.startsWith(COMPOSE_FAILURE)) continue;
		const stamp = event.timestamp ?? "";
		const time = /(\d\d:\d\d:\d\d\.\d{3})/.exec(stamp)?.[1] ?? stamp;
		const level = (event.messageType ?? "Default").toLowerCase();
		const where = [event.subsystem, event.category].filter(Boolean).join("/");
		entries.push({
			sortKey: stamp,
			severe: level === "error" || level === "fault",
			text: `${time} ${level} ${where ? `${where} ` : ""}${message}`,
		});
	}
	return entries;
}

/** `ndjson` of `log show` → up to {@link TAIL_LINES} readable lines; unresolved messages are never shown. */
export function iosTail(ndjson: string): string[] {
	return pick(iosEntries(ndjson));
}

/** How many of a `log show` ndjson's messages could not be composed (`<compose failure …>`). */
export function unresolvedShare(ndjson: string): { unresolved: number; total: number } {
	let unresolved = 0;
	let total = 0;
	for (const event of parseIos(ndjson)) {
		if (event.eventType !== "logEvent" || !event.eventMessage) continue;
		total += 1;
		if (event.eventMessage.startsWith(COMPOSE_FAILURE)) unresolved += 1;
	}
	return { unresolved, total };
}

function androidEntries(logcat: string): Entry[] {
	const entries: Entry[] = [];
	for (const line of logcat.split("\n")) {
		const m = /^(\d+\.\d+)\s+\d+\s+\d+\s+([VDIWEF])\s/.exec(line);
		if (!m) continue;
		entries.push({ sortKey: (m[1] ?? "").padStart(20, "0"), severe: "EFW".includes(m[2] ?? ""), text: line });
	}
	return entries;
}

/** `logcat -v epoch` text → up to {@link TAIL_LINES} lines, E/F/W first. */
export function androidTail(logcat: string): string[] {
	return pick(androidEntries(logcat));
}

/** Every readable line of a native log, whole, oldest first. */
export function logLines(platform: "ios" | "android", text: string): string[] {
	const entries = platform === "ios" ? iosEntries(text) : androidEntries(text);
	return entries.sort((a, b) => a.sortKey.localeCompare(b.sortKey)).map((entry) => entry.text);
}

/** Console block for a failed attempt: a header, then each line indented. Empty for no lines. */
export function formatNativeTail(lines: readonly string[]): string[] {
	if (lines.length === 0) return [];
	return [
		`  native log, last ${lines.length} line${lines.length === 1 ? "" : "s"} before the failure (full: native.log):`,
		...lines.map((l) => `    ${l}`),
	];
}
