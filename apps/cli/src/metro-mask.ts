import { stripVTControlCharacters } from "node:util";

/** How long an unfinished line (a prompt, a progress row) waits for its end before it is shown as far as it goes. */
const HOLD_MS = 250;
/** The longest unfinished line kept in memory; the rest of a longer one is not shown. */
export const MAX_LINE = 1024 * 1024;

const LINE_END = /[\r\n]/g;

/** The end of an unfinished line that may still turn out to be a credential: a JWT, a URL's password, a bearer token. */
const OPEN_TAILS: readonly [RegExp, string][] = [
	[/\beyJ[A-Za-z0-9_.-]*$/, "[redacted]"],
	[/(\/\/[^/\s:@]+:)[^/\s@]+$/, "$1[redacted]"],
	[/\b(Bearer|Basic|Digest)\s+\S+$/, "$1 [redacted]"],
];

/** `redact` for a line whose end is not in yet: what may be the start of a credential is masked as well. */
function redactOpen(redact: (text: string) => string, text: string): string {
	const plain = stripVTControlCharacters(text);
	const masked = redact(plain);
	const safe = OPEN_TAILS.reduce((out, [tail, mask]) => out.replace(tail, mask), masked);
	return safe === plain ? text : safe;
}

/** Runs `run` after `ms` unless the returned function is called first. */
type After = (ms: number, run: () => void) => () => void;

const unrefTimeout: After = (ms, run) => {
	const timer = setTimeout(run, ms);
	timer.unref();
	return () => clearTimeout(timer);
};

export type LineMasker = { write(chunk: Uint8Array): void /** show what is left of an unfinished line */; end(): void };

/**
 * Masks a byte stream line by line on its way to `show`: a chunk can end in the middle of a credential, so a line is
 * masked once all of it is there. An unfinished line is shown after {@link HOLD_MS} as far as it is safe; if its rest
 * changes what was shown (the start turned out to be a credential), the line is printed again in full below it.
 */
export function createLineMasker(
	redact: (text: string) => string,
	show: (chunk: Uint8Array) => void,
	{ after = unrefTimeout }: { after?: After } = {}
): LineMasker {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	/** the unfinished line as it came, and what of it is on screen */
	let open = "";
	let shown = "";
	let cut = false;
	let cancel: (() => void) | undefined;

	const emit = (text: string) => {
		if (text !== "") show(encoder.encode(text));
	};
	/** What to print so that the line reads `masked`, given what is on screen. */
	const rest = (masked: string) => (masked.startsWith(shown) ? masked.slice(shown.length) : `\n${masked}`);
	const reset = () => {
		cancel?.();
		cancel = undefined;
		open = "";
		shown = "";
	};
	const showOpen = () => {
		cancel = undefined;
		const masked = redactOpen(redact, open);
		emit(rest(masked));
		shown = masked;
	};

	const take = (text: string) => {
		let out = "";
		let from = 0;
		for (const { index: end } of text.matchAll(LINE_END)) {
			if (!cut) out += rest(redact(open + text.slice(from, end)));
			out += text[end];
			cut = false;
			reset();
			from = end + 1;
		}
		emit(out);
		if (cut || from === text.length) return;
		open += text.slice(from);
		if (open.length > MAX_LINE) {
			emit(`${rest(redactOpen(redact, open))} … [line cut]`);
			reset();
			cut = true;
			return;
		}
		cancel ??= after(HOLD_MS, showOpen);
	};

	return {
		write: (chunk) => take(decoder.decode(chunk, { stream: true })),
		end: () => {
			take(decoder.decode());
			if (open !== "") emit(rest(redactOpen(redact, open)));
			reset();
		},
	};
}

/** The mask for Metro's output, loaded only when a run needs it: `warden dev --help` must not pay for the e2e package. */
export async function loadMetroMask(): Promise<(text: string) => string> {
	return (await import("@delacour/warden-e2e/devtools/redact")).redactLines;
}

/** Is stdout a terminal? Piped or in a file, what Metro prints is read by a program. `stdoutTty` is the test seam. */
export const stdoutIsTty = (deps: { stdoutTty?: boolean }): boolean => deps.stdoutTty ?? process.stdout.isTTY === true;
