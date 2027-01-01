/** ANSI-aware string helpers: every cell is one column (the glyphs warden draws are all narrow). */

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const SGR_RESET = `${ESC}[0m`;
const ANSI_PATTERN = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)`, "y");

type Token = { kind: "ansi"; text: string } | { kind: "char"; text: string };

function tokenize(text: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < text.length) {
		if (text[i] === ESC) {
			ANSI_PATTERN.lastIndex = i;
			const match = ANSI_PATTERN.exec(text);
			if (match) {
				tokens.push({ kind: "ansi", text: match[0] });
				i += match[0].length;
				continue;
			}
		}
		const char = String.fromCodePoint(text.codePointAt(i) ?? 0);
		tokens.push({ kind: "char", text: char });
		i += char.length;
	}
	return tokens;
}

/** Visible columns of `text` (escape sequences count zero). */
export function visibleWidth(text: string): number {
	let width = 0;
	for (const token of tokenize(text)) if (token.kind === "char") width++;
	return width;
}

/** The visible columns `[from, to)` of `text`, keeping every escape sequence seen so styles carry across the cut. */
export function sliceColumns(text: string, from: number, to: number): string {
	let col = 0;
	let out = "";
	for (const token of tokenize(text)) {
		if (token.kind === "ansi") {
			out += token.text;
			continue;
		}
		if (col >= from && col < to) out += token.text;
		col++;
	}
	return out;
}

/** Cut to `width` columns, ending in `…` when something was dropped. */
export function truncate(text: string, width: number): string {
	if (width <= 0) return "";
	if (visibleWidth(text) <= width) return text;
	return `${sliceColumns(text, 0, width - 1)}${SGR_RESET}…`;
}

/** Exactly `width` columns: truncated, or padded with spaces; ends reset so styles never bleed into the next cell. */
export function fit(text: string, width: number): string {
	const cut = truncate(text, width);
	const pad = Math.max(0, width - visibleWidth(cut));
	return `${cut}${SGR_RESET}${" ".repeat(pad)}`;
}

/** Hard-wrap at `width` columns (no word logic: log lines are paths, URLs, stack frames). */
export function wrap(text: string, width: number): string[] {
	if (width <= 0) return [];
	const total = visibleWidth(text);
	if (total <= width) return [text];
	const rows: string[] = [];
	for (let from = 0; from < total; from += width) rows.push(sliceColumns(text, from, from + width));
	return rows;
}

/**
 * A code point a terminal acts on, or that reorders or breaks the text around it: C0 and DEL, C1 (U+0080-U+009F,
 * where U+009B is CSI and U+009D is OSC to a terminal that honours them), the line and paragraph separators, and the
 * bidi embeddings, overrides and isolates.
 */
function isControl(code: number): boolean {
	return (
		code < 32 ||
		(code >= 0x7f && code <= 0x9f) ||
		code === 0x2028 ||
		code === 0x2029 ||
		(code >= 0x202a && code <= 0x202e) ||
		(code >= 0x2066 && code <= 0x2069)
	);
}

const isSgr = (ansi: string): boolean => ansi.startsWith(`${ESC}[`) && ansi.endsWith("m");

/**
 * Drop everything but printable text and SGR colours: cursor moves, OSC, `\r`, tabs (two spaces) and every other
 * control character ({@link isControl}).
 */
export function sanitizeLine(text: string): string {
	let out = "";
	for (const token of tokenize(text)) {
		if (token.kind === "ansi") {
			if (isSgr(token.text)) out += token.text;
			continue;
		}
		const code = token.text.codePointAt(0) ?? 0;
		if (code === 9) out += "  ";
		else if (!isControl(code)) out += token.text;
	}
	return out;
}

/** {@link sanitizeLine} on each line of `text`; the line breaks stay. */
export function sanitizeLines(text: string): string {
	return text.split("\n").map(sanitizeLine).join("\n");
}

/**
 * Text from an app or another machine as one entry of plain output: {@link sanitizeLine} per line, and every line
 * after the first starts with `indent`, so the text cannot begin what reads as another entry.
 */
export function sanitizeEntry(text: string, indent = "    "): string {
	return text.split("\n").map(sanitizeLine).join(`\n${indent}`);
}

/** Text from an app or another machine inside one line: {@link sanitizeLine}, a line break shown as `\n`. */
export function sanitizeField(text: string): string {
	return text.split("\n").map(sanitizeLine).join("\\n");
}

/** what a live display redraws with: cursor up / to column, erase line / below, hide and show the cursor */
const REDRAW = new RegExp(`^${ESC}\\[(?:[0-9;]*[AGKJ]|\\?25[hl])$`);

/**
 * Another machine's terminal output, as it streams: line breaks, `\r`, tabs, SGR colours and the sequences a live
 * display redraws with stay; every other escape sequence (OSC: title, clipboard, hyperlinks; cursor addressing;
 * modes) and control character ({@link isControl}) is dropped.
 */
export function sanitizeRemote(text: string): string {
	let out = "";
	for (const token of tokenize(text)) {
		if (token.kind === "ansi") {
			if (isSgr(token.text) || REDRAW.test(token.text)) out += token.text;
			continue;
		}
		const code = token.text.codePointAt(0) ?? 0;
		if (code === 9 || code === 10 || code === 13 || !isControl(code)) out += token.text;
	}
	return out;
}

/**
 * Where the escape sequence that `text` ends in the middle of starts, or `text.length` when it ends in none: a
 * stream holds that tail back until the rest arrives. A tail over `max` is not waited for.
 */
export function partialEscapeAt(text: string, max = 256): number {
	const at = text.lastIndexOf(ESC);
	if (at < 0 || text.length - at > max) return text.length;
	ANSI_PATTERN.lastIndex = at;
	if (ANSI_PATTERN.exec(text) !== null) return text.length;
	const tail = text.slice(at + 1);
	if (tail === "") {
		// that ESC may be the first half of the `ESC \` that ends an OSC begun earlier: hold the whole OSC back
		const osc = text.lastIndexOf(`${ESC}]`, at - 1);
		const body = osc < 0 ? "" : text.slice(osc, at);
		if (osc >= 0 && text.length - osc <= max && !body.includes(BEL) && !body.includes(`${ESC}\\`)) return osc;
	}
	// a lone ESC, or the start of a CSI / OSC that has not ended yet
	return tail === "" || /^\[[0-9;?]*[ -/]*$/.test(tail) || tail.startsWith("]") ? at : text.length;
}

/** Remove every escape sequence (tests and plain-text comparisons). */
export function stripAnsi(text: string): string {
	let out = "";
	for (const token of tokenize(text)) if (token.kind === "char") out += token.text;
	return out;
}

export { SGR_RESET };
