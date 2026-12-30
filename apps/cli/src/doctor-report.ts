import type { CommandContext } from "./context";
import { sanitizeLine, stripAnsi } from "./dev-tui/ansi";
import { emit, heading, plural } from "./output";
import { withSpinner } from "./spinner-context";
import { SYMBOLS, type Ui } from "./ui";

/**
 * How every doctor (`warden doctor`, `doctor --leases`, `host doctor`, `perf doctor`) prints. Each keeps its own check
 * type and `--json` document, which other warden versions and CI read, and maps its checks onto these rows.
 *
 * At a terminal: titled groups, details wrapped beside the name, a problem's fix on its own line, and a tally last.
 * Piped: one line per check, unwrapped, so it can be searched.
 */

export type DoctorStatus = "ok" | "warn" | "fail" | "skip";

/** `hint` is what to do about it. When `detail` already says it, it is shown once. */
export type DoctorRow = { name?: string; status: DoctorStatus; detail: string; hint?: string };

/**
 * A check of either `host doctor`, as its `--json` prints it. `warning`: passed, but worth a look (never fails the
 * doctor). `hint`: what to do about it; `detail` says it too.
 */
export type HostCheck = { name: string; ok: boolean; detail: string; warning?: true; hint?: string };

export const hostWarning = (name: string, detail: string, hint?: string): HostCheck => ({
	name,
	ok: true,
	warning: true,
	detail,
	...(hint ? { hint } : {}),
});

export function hostRow({ ok, warning, ...row }: HostCheck): DoctorRow {
	return { ...row, status: !ok ? "fail" : warning ? "warn" : "ok" };
}

export type DoctorGroup = { title: string; rows: DoctorRow[] };

export type DoctorReport = {
	json: boolean;
	/** the `--json` document */
	data: unknown;
	/** `doctor`, `host doctor`, … */
	scope: string;
	/** what was checked, beside the title: a host, a device */
	subject?: string;
	groups: DoctorGroup[];
	/** replaces the counts in the last line */
	closing?: string;
};

type Style = Pick<Ui, "color" | "rich" | "columns"> & { home?: string };

const INDENT = "  ";
/** Below this many columns for the detail it goes under the name instead of beside it. */
const MIN_DETAIL = 40;

/**
 * The detail without the fix it carries: `not enrolled: warden host enroll` → `not enrolled`. The word that joined them
 * (`… — or fetch it`, `…, so turn it off`) goes too: a hint has to make sense by itself, in `--json`.
 */
export function whatOf({ detail, hint }: DoctorRow): string {
	if (!hint) return detail;
	if (detail.endsWith(hint)) return detail.slice(0, -hint.length).replace(/(?:\s*[—;:,.])?(?:\s+(?:or|so))?\s*$/, "");
	return detail.replace(` (${hint})`, "");
}

/** Printable text only: a detail may quote another machine, and must not colour, move or start a line. */
function lines(text: string): string[] {
	return stripAnsi(text)
		.split("\n")
		.map(sanitizeLine)
		.filter((line) => line.trim() !== "");
}

/** Words, with a `` `command with spaces` `` kept as one. */
function words(text: string): string[] {
	return text.match(/(?:`[^`]*`|\S)+/g) ?? [];
}

/** Word wrap. A word longer than `width` (a path) keeps its own line, whole, so it can still be copied. */
function wrapWords(text: string, width: number): string[] {
	const out: string[] = [];
	let line = "";
	for (const word of words(text)) {
		if (line !== "" && line.length + 1 + word.length > width) {
			out.push(line);
			line = word;
		} else line = line === "" ? word : `${line} ${word}`;
	}
	return line === "" ? out : [...out, line];
}

/** `~` for the home directory where a path starts with it, never inside a longer one (`/Volumes/Backup/Users/me/…`). */
function tildeHome(text: string, home: string | undefined): string {
	if (!home || home === "/") return text;
	const start = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return text.replace(new RegExp(`(?<![^\\s"'\`(=:,;])${start}/`, "g"), "~/");
}

function glyph(color: Style["color"], status: DoctorStatus): string {
	switch (status) {
		case "ok":
			return color.green(SYMBOLS.ok);
		case "warn":
			return color.yellow(SYMBOLS.warn);
		case "fail":
			return color.red(SYMBOLS.fail);
		case "skip":
			return color.dim(SYMBOLS.idle);
	}
}

function richRow(row: DoctorRow, nameWidth: number, style: Style): string[] {
	const { color } = style;
	const quiet = row.status === "ok" || row.status === "skip";
	const paint = (text: string): string => {
		if (color.level === 0) return text;
		return quiet ? color.dim(text) : text.replace(/`([^`]+)`/g, (_, command: string) => color.cyan(command));
	};
	const lead = `${INDENT}${glyph(color, row.status)} `;
	const leadWidth = INDENT.length + 2;
	const beside = leadWidth + (nameWidth === 0 ? 0 : nameWidth + 2);
	// one column short of the edge: a line filling the last column can wrap on some terminals
	const room = style.columns - 1;
	const stacked = nameWidth > 0 && room - beside < MIN_DETAIL;
	const at = stacked ? leadWidth : beside;
	const width = Math.max(1, room - at);
	const wrap = (text: string, max: number): string[] =>
		lines(text).flatMap((line) => wrapWords(tildeHome(line, style.home), max));
	const body = [
		...wrap(whatOf(row), width).map(paint),
		...(row.hint
			? wrap(row.hint, width - 2).map((line, i) => `${i === 0 ? color.cyan(SYMBOLS.next) : " "} ${paint(line)}`)
			: []),
	];
	const pad = " ".repeat(at);
	if (stacked) return [`${lead}${row.name ?? ""}`, ...body.map((line) => pad + line)];
	const name = nameWidth === 0 ? "" : `${(row.name ?? "").padEnd(nameWidth)}  `;
	const [first = "", ...rest] = body;
	return [`${lead}${name}${first}`.trimEnd(), ...rest.map((line) => pad + line)];
}

function plainRow(row: DoctorRow, nameWidth: number, { color }: Style): string {
	const what = whatOf(row);
	const said = row.hint && what === row.detail ? `${row.detail} — ${row.hint}` : row.detail;
	const text = lines(said).join("; ");
	const name = nameWidth === 0 ? "" : `${(row.name ?? "").padEnd(nameWidth)}  `;
	return `${glyph(color, row.status)} ${name}${row.status === "ok" ? color.dim(text) : text}`.trimEnd();
}

export function renderDoctor(groups: readonly DoctorGroup[], style: Style): string {
	const shown = groups.filter((group) => group.rows.length > 0);
	const nameWidth = Math.max(0, ...shown.flatMap((group) => group.rows.map((row) => row.name?.length ?? 0)));
	if (!style.rich) return shown.flatMap((g) => g.rows.map((row) => plainRow(row, nameWidth, style))).join("\n");
	return shown
		.map((g) => [style.color.bold(g.title), ...g.rows.flatMap((row) => richRow(row, nameWidth, style))].join("\n"))
		.join("\n\n");
}

/** `1 failed (db) · 7 warnings · 16 ok`: worst first. */
export function tally(groups: readonly DoctorGroup[]): string {
	const rows = groups.flatMap((group) => group.rows);
	const of = (status: DoctorStatus) => rows.filter((row) => row.status === status);
	const failed = of("fail");
	const names = failed.flatMap((row) => (row.name ? [row.name] : [])).join(", ");
	const [warned, passed, skipped] = [of("warn").length, of("ok").length, of("skip").length];
	return [
		...(failed.length > 0 ? [`${failed.length} failed${names ? ` (${names})` : ""}`] : []),
		...(warned > 0 ? [plural(warned, "warning")] : []),
		...(passed > 0 ? [`${passed} ok`] : []),
		...(skipped > 0 ? [`${skipped} skipped`] : []),
	].join(" · ");
}

/** The worst status there is, for the last line's glyph; a skip says nothing. */
function verdict(groups: readonly DoctorGroup[]): DoctorStatus {
	const has = (status: DoctorStatus) => groups.some((g) => g.rows.some((row) => row.status === status));
	return has("fail") ? "fail" : has("warn") ? "warn" : "ok";
}

/** Rows on stdout; at a terminal also the title above and the tally below, on stderr like every heading. */
export function emitDoctor(ctx: CommandContext, report: DoctorReport): void {
	const { json, data, scope, subject, groups } = report;
	const framed = ctx.ui.rich && !json;
	if (framed) {
		heading(ctx, scope, subject);
		ctx.err("");
	}
	const home = ctx.env.HOME;
	emit(ctx, json, data, json ? "" : renderDoctor(groups, { ...ctx.ui, ...(home ? { home } : {}) }));
	if (!framed) return;
	ctx.err("");
	ctx.err(`${glyph(ctx.ui.color, verdict(groups))} ${report.closing ?? tally(groups)}`);
}

/** Checks take seconds (Xcode, ssh, a helper probe): a spinner says so, only where a person is watching. */
export function whileChecking<T>(
	ctx: CommandContext,
	json: boolean,
	text: string,
	work: (ctx: CommandContext) => Promise<T>
): Promise<T> {
	return ctx.ui.rich && !json ? withSpinner(ctx, text, work) : work(ctx);
}
