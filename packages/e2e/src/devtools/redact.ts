import { stripVTControlCharacters } from "node:util";
import type { ConsoleLine, NetworkEntry } from "./devtools.types";

export const REDACTED = "[redacted]";

/** A header whose value is a credential: `authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-csrf-token`, … */
const SECRET_HEADER = /auth|cookie|token|secret|key|session|password|signature|credential/i;

/** A field name (JSON key, form or query parameter) whose value is a credential. */
const SECRET_NAME =
	"(?:token|secret|passw(?:or)?d|passphrase|api[_-]?key|auth(?!ors?\\b)|credential|session[_-]?id|cookie|jwt|otp)";

/** An error's name, not a field: `AuthApiError: Invalid login credentials`. */
const ERROR_NAME = "(?:Error|Exception)";
/** Not a secret: a flag or an unset value (`isAuthenticated: false`, `token: null`). */
const LITERAL = "(?:true|false|null|undefined)";

/** `"access_token": "…"` (an escaped quote inside, or no closing quote in a cut body, included). */
const JSON_STRING_FIELD = new RegExp(`("(?=[^"\\\\]*${SECRET_NAME})[^"\\\\]*"\\s*:\\s*")(?:[^"\\\\]|\\\\.)*`, "gi");
/** `"otp_secret": 123456`. */
const JSON_SCALAR_FIELD = new RegExp(
	`("(?=[^"\\\\]*${SECRET_NAME})[^"\\\\]*"\\s*:\\s*)(?!["\\s{\\[]|${LITERAL}(?:[,}\\]\\s]|$))[^,}\\]\\s]+`,
	"gi"
);
/** `\"password\":\"…\"`: the same field in JSON that was itself put in a string, its quotes escaped. */
const ESCAPED_JSON_FIELD = new RegExp(
	`((?<!\\\\)\\\\+"(?=[^"\\\\]*${SECRET_NAME})[^"\\\\]*\\\\+"\\s*:\\s*\\\\+")(?:[^"\\\\]|\\\\+[^"\\\\])*`,
	"gi"
);
/** A `Cookie:` / `Authorization:` line as a log prints it: the whole value, to the end of the line. */
const HEADER_LINE =
	/((?<![A-Za-z0-9_.])(?:(?:set-)?cookie|(?:proxy-)?authorization)\s*[:=][ \t]*)(?![ \t])[^\r\n"']+/gi;
/**
 * Not a name: a source file called like a credential, before its position or an error (`src/auth.ts:12:5`,
 * `/app/auth.ts: Unexpected token`, `AuthManager.java:123`).
 */
const SOURCE_FILE = "(?![A-Za-z0-9_.-]*\\.(?:[cm]?[jt]sx?:|(?:java|kt|swift|mm?|bundle):\\d))";
/** `password=…` in a form body or a query string, `token: '…'` in a log line. A quoted value is masked whole. */
const PAIR = new RegExp(
	`((?<![A-Za-z0-9_.-])${SOURCE_FILE}(?![A-Za-z0-9_.-]*${ERROR_NAME}\\s*[=:])(?=[A-Za-z0-9_.-]*${SECRET_NAME})[A-Za-z0-9_.-]+\\s*[=:]\\s*)(?!${LITERAL}[)\\]]*(?:[\\s&"',;}]|$))(?:\\\\+"(?:[^"\\\\]|\\\\+[^"\\\\])*|"(?:[^"\\\\]|\\\\.)*|'[^']*|(?:(?:Bearer|Basic|Digest)\\s+)?[^\\s&"',;}]+)`,
	"gi"
);
const BEARER = /\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/g;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
/** `https://user:password@host`. */
const URL_PASSWORD = /(\/\/[^/\s:@]+:)[^/\s@]+@/g;

/** The quote a masked value opened with, kept so the text around it still reads. */
const opener = (value: string): string => /^(?:\\*"|')/.exec(value)?.[0] ?? "";

/**
 * Mask what looks like a credential in app-written text (a request or response body, a URL, a console line): the
 * value of a field named like one (`access_token`, `password`, `client_secret`, `apiKey`, …) in JSON, a form body or
 * a query string, `Bearer` / `Basic` credentials and JWTs. Everything else is left as it is. Text with terminal
 * colours is matched without them, and loses them only when something in it is masked.
 */
export function redactText(text: string): string {
	if (!text.includes("\u001b")) return redactPlain(text);
	const plain = stripVTControlCharacters(text);
	const masked = redactPlain(plain);
	return masked === plain ? text : masked;
}

function redactPlain(text: string): string {
	return text
		.replace(JWT, REDACTED)
		.replace(URL_PASSWORD, `$1${REDACTED}@`)
		.replace(JSON_STRING_FIELD, `$1${REDACTED}`)
		.replace(JSON_SCALAR_FIELD, `$1"${REDACTED}"`)
		.replace(ESCAPED_JSON_FIELD, `$1${REDACTED}`)
		.replace(HEADER_LINE, `$1${REDACTED}`)
		.replace(PAIR, (match: string, head: string) => {
			const value = match.slice(head.length);
			return value === REDACTED ? match : `${head}${opener(value)}${REDACTED}`;
		})
		.replace(BEARER, `$1 ${REDACTED}`);
}

/** {@link redactText} on each line of `text` alone, so a quote one line leaves open cannot swallow the next ones. */
export const redactLines = (text: string): string => text.split("\n").map(redactText).join("\n");

function redactHeaders(headers: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(headers).map(([name, value]) => [name, SECRET_HEADER.test(name) ? REDACTED : redactText(value)])
	);
}

/** `entry` as it is written to `network.jsonl`: credential headers masked, bodies, the URL and the error through {@link redactText}. */
export function redactNetworkEntry(entry: NetworkEntry): NetworkEntry {
	const out: NetworkEntry = {
		...entry,
		url: redactText(entry.url),
		requestHeaders: redactHeaders(entry.requestHeaders),
		responseHeaders: redactHeaders(entry.responseHeaders),
	};
	if (entry.requestBody !== undefined) out.requestBody = redactText(entry.requestBody);
	if (entry.responseBody !== undefined) out.responseBody = redactText(entry.responseBody);
	if (entry.error !== undefined) out.error = redactText(entry.error);
	return out;
}

/** An argument that only labels the next one: `"token:"`, `"access token ="`, `"password"`, `"Cookie:"`. */
const LABEL_END = new RegExp(`${SECRET_NAME}[A-Za-z0-9_-]*["']?\\s*[:=]?\\s*$`, "i");
/** A label that is an error's name, and an argument that is no secret whatever its label: see the patterns above. */
const ERROR_LABEL = new RegExp(`${ERROR_NAME}["']?\\s*[:=]?\\s*$`);
const LITERAL_ARG = new RegExp(`^${LITERAL}$`);
const isLabel = (text: string): boolean => LABEL_END.test(text) && !ERROR_LABEL.test(text);
/** A `%s`-style placeholder in a console format string. */
const SPECIFIER = /%[sdifoOjc]/g;

/** Which of `args` hold a credential's value: the one after a label, and the one a format string puts after a label. */
function labelledArgs(args: string[]): Set<number> {
	const labelled = new Set<number>();
	const format = args[0] ?? "";
	let substituted = 0;
	let from = 0;
	for (const specifier of format.matchAll(SPECIFIER)) {
		substituted += 1;
		if (isLabel(format.slice(from, specifier.index))) labelled.add(substituted);
		from = specifier.index + specifier[0].length;
	}
	for (let index = Math.max(1, substituted); index < args.length - 1; index += 1) {
		if (isLabel(args[index] ?? "")) labelled.add(index + 1);
	}
	if (args.length > substituted + 1 && isLabel(format.slice(from))) labelled.add(substituted + 1);
	return labelled;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `line` as it is written to `console.jsonl`: its text and arguments through {@link redactText}. An argument logged
 * after its label (`console.log("token:", token)`, `console.log("token=%s", token)`) is masked whole, in `args` and
 * where it stands in `text`.
 */
export function redactConsoleLine(line: ConsoleLine): ConsoleLine {
	if (line.args === undefined) return { ...line, text: redactText(line.text) };
	const labelled = labelledArgs(line.args);
	let text = line.text;
	for (const index of labelled) {
		const value = line.args[index] ?? "";
		if (value === "" || LITERAL_ARG.test(value)) {
			labelled.delete(index);
			continue;
		}
		text = text.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(value)}(?![A-Za-z0-9])`, "g"), REDACTED);
	}
	return {
		...line,
		text: redactText(text),
		args: line.args.map((arg, index) => (labelled.has(index) ? REDACTED : redactText(arg))),
	};
}
