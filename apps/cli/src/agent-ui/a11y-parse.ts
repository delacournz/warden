import { A11Y_RULE_IDS } from "@delacour/warden-core/a11y/a11y.config";
import type { A11yEventKind, A11yIgnore, A11yRuleId, A11ySeverity } from "@delacour/warden-e2e/a11y/a11y.types";
import type { AnnouncingKind } from "@delacour/warden-e2e/a11y/announcements";
import { err, ok, type Result } from "@delacour/warden-types/result";

const isRule = (v: string): v is A11yRuleId => (A11Y_RULE_IDS as readonly string[]).includes(v);
const RULES = A11Y_RULE_IDS.join(", ");

export type AuditFlags = { rules?: A11yRuleId[]; ignore: A11yIgnore[]; minSeverity: A11ySeverity };

/** Validates each `--rule` id, in order; the first unknown one is the error. */
function parseRules(raw: readonly string[]): Result<A11yRuleId[]> {
	const rules: A11yRuleId[] = [];
	for (const rule of raw) {
		if (!isRule(rule)) return err(`unknown rule "${rule}" (use ${RULES})`);
		rules.push(rule);
	}
	return ok(rules);
}

/** One `--ignore <rule[:identifier]>` spec. */
function parseIgnoreSpec(spec: string): Result<A11yIgnore> {
	const at = spec.indexOf(":");
	const rule = at === -1 ? spec : spec.slice(0, at);
	const identifier = at === -1 ? undefined : spec.slice(at + 1);
	if (!isRule(rule)) return err(`unknown rule "${rule}" in --ignore ${spec} (use ${RULES})`);
	if (identifier === "") return err(`--ignore ${spec} has an empty identifier (use <rule> or <rule>:<identifier>)`);
	return ok(identifier === undefined ? { rule } : { rule, identifier });
}

/** Validates each `--ignore` spec, in order; the first bad one is the error. */
function parseIgnores(raw: readonly string[]): Result<A11yIgnore[]> {
	const ignore: A11yIgnore[] = [];
	for (const spec of raw) {
		const parsed = parseIgnoreSpec(spec);
		if (!parsed.success) return parsed;
		ignore.push(parsed.data);
	}
	return ok(ignore);
}

/** `--rule <id>…`, `--ignore <rule[:identifier]>…`, `--min-severity error|warning` (default `error`). */
export function parseAuditFlags(opts: {
	rule?: string[];
	ignore?: string[];
	minSeverity?: string;
}): Result<AuditFlags> {
	const rules = parseRules(opts.rule ?? []);
	if (!rules.success) return rules;
	const ignore = parseIgnores(opts.ignore ?? []);
	if (!ignore.success) return ignore;
	const minSeverity = opts.minSeverity ?? "error";
	if (minSeverity !== "error" && minSeverity !== "warning") {
		return err(`--min-severity must be error or warning, got "${minSeverity}"`);
	}
	return ok({ ...(rules.data.length > 0 ? { rules: rules.data } : {}), ignore: ignore.data, minSeverity });
}

/** `--since <cursor>`: the opaque whole number an earlier `announcements` / `spoken` printed. */
export function parseCursor(raw: string | undefined): Result<number | undefined> {
	if (raw === undefined) return ok(undefined);
	return /^\d+$/.test(raw) ? ok(Number(raw)) : err(`--since must be a whole number cursor, got "${raw}"`);
}

export type FocusStep = "next" | "prev" | "activate" | "status";

export function parseFocusStep(raw: string | undefined): Result<FocusStep> {
	return raw === "next" || raw === "prev" || raw === "activate" || raw === "status"
		? ok(raw)
		: err("a11y focus needs next, prev, activate or status");
}

const EVENT_KINDS: readonly A11yEventKind[] = ["announcement", "live-region", "screen-changed", "layout-changed"];
const ANNOUNCING_KINDS: readonly A11yEventKind[] = ["announcement", "live-region"];

/** The flags of `a11y announcements` beyond `--since`. */
export type AnnouncementFlagValues = {
	wait?: string;
	times?: string;
	within?: string;
	kind?: string;
	all?: boolean;
	follow?: boolean;
};

export type AnnouncementWait = {
	match: string | RegExp;
	/** `--times`: count mode (a quiet window makes the count final) */
	times?: number;
	withinMs: number;
	kind?: AnnouncingKind;
};

export type AnnouncementFlags = {
	/** the kinds listed / followed (default: announcement, live-region) */
	kinds: ReadonlySet<A11yEventKind>;
	wait?: AnnouncementWait;
	follow: boolean;
};

/** `--wait <text|/re/flags>`: a RegExp when written between slashes, else a substring. */
export function parseTextOrRegExp(raw: string): Result<string | RegExp> {
	const re = /^\/(.*)\/([dgimsuvy]*)$/s.exec(raw);
	if (re === null) return raw === "" ? err("--wait needs a text or /regexp/") : ok(raw);
	try {
		return ok(new RegExp(re[1] ?? "", re[2]));
	} catch (error) {
		return err(`--wait ${raw} is not a valid regexp: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function wholeNumber(flag: string, raw: string): Result<number> {
	return /^\d+$/.test(raw) ? ok(Number(raw)) : err(`${flag} must be a whole number, got "${raw}"`);
}

function parseKinds(raw: string): Result<A11yEventKind[]> {
	const kinds: A11yEventKind[] = [];
	for (const part of raw.split(",").map((k) => k.trim())) {
		const kind = EVENT_KINDS.find((k) => k === part);
		if (kind === undefined) return err(`--kind takes ${EVENT_KINDS.join(", ")} (comma-separated), got "${part}"`);
		kinds.push(kind);
	}
	return ok(kinds);
}

/** `--wait`'s own flags, once `--wait` is known to be there; `kinds` is the parsed `--kind` list, if any. */
function parseWait(
	opts: AnnouncementFlagValues & { wait: string },
	kinds: readonly A11yEventKind[] | undefined,
	defaultWithinMs: number
): Result<AnnouncementWait> {
	const match = parseTextOrRegExp(opts.wait);
	if (!match.success) return match;
	const times = opts.times === undefined ? undefined : wholeNumber("--times", opts.times);
	if (times !== undefined && !times.success) return times;
	const within = opts.within === undefined ? ok(defaultWithinMs) : wholeNumber("--within", opts.within);
	if (!within.success) return within;
	const [kind, ...more] = kinds ?? [];
	if (kinds !== undefined && (more.length > 0 || (kind !== "announcement" && kind !== "live-region"))) {
		return err("--wait takes one --kind: announcement or live-region");
	}
	return ok({
		match: match.data,
		withinMs: within.data,
		...(times === undefined ? {} : { times: times.data }),
		...(kind === "announcement" || kind === "live-region" ? { kind } : {}),
	});
}

/**
 * `--wait <m> [--times n] [--within ms] [--kind k]`, `--kind a,b` / `--all` (what is listed), `--follow`. `--times` and
 * `--within` need `--wait`; `--wait` takes one announcing `--kind` and no `--follow` or `--all`.
 */
export function parseAnnouncementFlags(
	opts: AnnouncementFlagValues,
	defaultWithinMs: number
): Result<AnnouncementFlags> {
	if (opts.all === true && opts.kind !== undefined) return err("--all and --kind do not go together");
	const kinds = opts.kind === undefined ? undefined : parseKinds(opts.kind);
	if (kinds !== undefined && !kinds.success) return kinds;
	const listed = new Set(opts.all === true ? EVENT_KINDS : (kinds?.data ?? ANNOUNCING_KINDS));
	const follow = opts.follow === true;
	const { wait } = opts;
	if (wait === undefined) {
		if (opts.times !== undefined || opts.within !== undefined)
			return err("--times and --within need --wait <text|/re/>");
		return ok({ kinds: listed, follow });
	}
	if (follow) return err("--wait and --follow do not go together");
	if (opts.all === true) return err("--wait looks at announcements and live regions only; drop --all");
	const parsed = parseWait({ ...opts, wait }, kinds?.data, defaultWithinMs);
	return parsed.success ? ok({ kinds: listed, follow, wait: parsed.data }) : parsed;
}
