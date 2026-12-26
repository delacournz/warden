/** The most characters of JSON one tool reply carries. */
export const MAX_RESPONSE_CHARS = 60_000;

/** The most characters of any one string inside a reply (a console line, a response body, an evaluated value). */
export const MAX_STRING_CHARS = 4_000;

/** Which end of a list survives a cut: logs are newest-last (`last`), a component tree is read top-down (`first`). */
export type Keep = "first" | "last";

export type CapOptions = { keep: Keep; maxChars?: number; maxString?: number };

/**
 * `fits: false` = still over the limit with every list emptied; the caller answers an error instead.
 * `notes` say what was cut, one per kind of cut, for the notice beside the data.
 */
export type Capped = { fits: boolean; value: unknown; notes: string[] };

/** The name a root-level list gets in a note. */
const ROOT = "entries";

/** The name a list under any other key gets in a note. */
const UNNAMED = "a list";

/** A key warden's own results use: a short identifier. */
const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;

/**
 * The name a list under `key` gets in a note. A note is read as warden's own words and a result can hold objects the
 * app shaped (an evaluated value), so only a key that is a short identifier is repeated; any other reads `a list`.
 */
const listName = (key: string): string => (PLAIN_KEY.test(key) ? key : UNNAMED);

type Cut = { strings: number };

/** A copy of `value` with every string over `max` cut and marked. */
function cutStrings(value: unknown, max: number, cut: Cut): unknown {
	if (typeof value === "string") {
		if (value.length <= max) return value;
		cut.strings += 1;
		return `${value.slice(0, max)}… [truncated ${value.length - max} chars]`;
	}
	if (Array.isArray(value)) return value.map((item) => cutStrings(item, max, cut));
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cutStrings(item, max, cut)]));
	}
	return value;
}

const jsonLength = (value: unknown): number => JSON.stringify(value)?.length ?? 0;

type Holder = Record<string, unknown> | unknown[];

/** One list inside the value: where it hangs, so it can be swapped for a shorter one. */
type ListRef = {
	name: string;
	holder: Holder;
	key: string | number;
	list: unknown[];
	/** The lists that enclose this one, outermost first. */
	within: readonly unknown[][];
	size: number;
};

/** Where a value hangs: the name its list gets in a note, what holds it, and the lists that enclose it. */
type Place = { name: string; holder: Holder; key: string | number; within: readonly unknown[][] };

function collectLists(value: unknown, place: Place, into: ListRef[]): void {
	if (Array.isArray(value)) {
		if (value.length > 0) into.push({ ...place, list: value, size: jsonLength(value) });
		const within = [...place.within, value];
		value.forEach((item, index) => {
			collectLists(item, { name: place.name, holder: value, key: index, within }, into);
		});
		return;
	}
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		for (const [key, item] of Object.entries(record)) {
			collectLists(item, { name: listName(key), holder: record, key, within: place.within }, into);
		}
	}
}

/**
 * The list to shorten next. Start at the largest (always an outermost one) and cut it, unless shedding `excess` would
 * empty it: only then go into the largest list inside it that can shed `excess` alone, and ask the same there. So a
 * flat list of rows loses rows, whatever the excess, and a one-element list keeps its element while the long list
 * inside it is shortened.
 */
function pickList(lists: readonly ListRef[], excess: number, keep: Keep): ListRef | undefined {
	const bySize = (a: ListRef, b: ListRef): number => b.size - a.size;
	let current = [...lists].sort(bySize)[0];
	while (current !== undefined && dropCount(current.list, excess, keep) === current.list.length) {
		const outer = current.list;
		const inner = lists.filter((ref) => ref.within.includes(outer) && ref.size >= excess).sort(bySize)[0];
		if (inner === undefined) break;
		current = inner;
	}
	return current;
}

/** How many elements to drop from the `keep`-opposite end of `list` to shed `excess` characters (all, if it must). */
function dropCount(list: readonly unknown[], excess: number, keep: Keep): number {
	let shed = 0;
	let dropped = 0;
	while (dropped < list.length && shed < excess) {
		const index = keep === "last" ? dropped : list.length - 1 - dropped;
		shed += jsonLength(list[index]) + 1;
		dropped += 1;
	}
	return dropped;
}

/** Swap `ref`'s list for one `excess` characters shorter, and write (or update) its note. `lengths` remembers how long each list was before its first cut. */
function shorten(ref: ListRef, excess: number, keep: Keep, lengths: Map<unknown[], number>, notes: string[]): void {
	const drop = dropCount(ref.list, excess, keep);
	const kept = keep === "last" ? ref.list.slice(drop) : ref.list.slice(0, ref.list.length - drop);
	const original = lengths.get(ref.list) ?? ref.list.length;
	lengths.delete(ref.list);
	lengths.set(kept, original);
	(ref.holder as Record<string | number, unknown>)[ref.key] = kept;
	recount(ref.holder, ref.list.length - kept.length);
	const note = `${ref.name}: the ${keep} ${kept.length} of ${original} kept`;
	const stale = notes.findIndex((n) => n.startsWith(`${ref.name}: `) && n.endsWith(` of ${original} kept`));
	if (stale >= 0) notes[stale] = note;
	else notes.push(note);
}

/** A result that reports its own `truncated` flag (the component tree) says so once a list of it was shortened. */
function markTruncated(value: unknown): void {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return;
	const record = value as Record<string, unknown>;
	if (record.truncated === false) record.truncated = true;
}

/**
 * The record that holds a list just cut by `dropped` elements keeps its own counts true: `truncated` turns true, and
 * `shown` / `omitted` (a `ui snapshot` result) move by `dropped`, so an agent reading the envelope alone is not told
 * it saw the whole screen.
 */
function recount(holder: Holder, dropped: number): void {
	if (Array.isArray(holder) || dropped <= 0) return;
	markTruncated(holder);
	if (typeof holder.shown === "number" && typeof holder.omitted === "number" && holder.shown >= dropped) {
		holder.shown -= dropped;
		holder.omitted += dropped;
	}
}

/**
 * Bound a tool's data without changing its shape. Data within the limit is returned untouched. Over it, long strings
 * are cut in place, then lists (`pickList`) lose elements from the end `keep` does not name until the JSON fits. Keys, scalars and the nesting stay, so the reply still parses
 * as the tool's result.
 */
export function capValue(value: unknown, options: CapOptions): Capped {
	const maxChars = options.maxChars ?? MAX_RESPONSE_CHARS;
	const maxString = options.maxString ?? MAX_STRING_CHARS;
	if (jsonLength(value) <= maxChars) return { fits: true, value, notes: [] };
	const cut: Cut = { strings: 0 };
	const root: { value: unknown } = { value: cutStrings(value, maxString, cut) };
	const notes: string[] = [];
	if (cut.strings > 0) notes.push(`${cut.strings} string${cut.strings === 1 ? "" : "s"} cut at ${maxString} chars`);

	const lengths = new Map<unknown[], number>();
	for (;;) {
		const excess = jsonLength(root.value) - maxChars;
		if (excess <= 0) break;
		const lists: ListRef[] = [];
		collectLists(root.value, { name: ROOT, holder: root as Record<string, unknown>, key: "value", within: [] }, lists);
		const next = pickList(lists, excess, options.keep);
		if (next === undefined) return { fits: false, value: root.value, notes };
		shorten(next, excess, options.keep, lengths, notes);
	}
	if (lengths.size > 0) markTruncated(root.value);
	return { fits: true, value: root.value, notes };
}
