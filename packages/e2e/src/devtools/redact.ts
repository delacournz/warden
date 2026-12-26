import type { ConsoleLine, NetworkEntry } from "./devtools.types";

export const REDACTED = "[redacted]";

/** A header whose value is a credential: `authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-csrf-token`, … */
const SECRET_HEADER = /auth|cookie|token|secret|key|session|password|signature|credential/i;

/** A field name (JSON key, form or query parameter) whose value is a credential. */
const SECRET_NAME =
	"(?:token|secret|passw(?:or)?d|passphrase|api[_-]?key|auth(?!ors?\\b)|credential|session[_-]?id|cookie|jwt|otp)";

/** `"access_token": "…"` (an escaped quote inside, or no closing quote in a cut body, included). */
const JSON_STRING_FIELD = new RegExp(`("(?=[^"\\\\]*${SECRET_NAME})[^"\\\\]*"\\s*:\\s*")(?:[^"\\\\]|\\\\.)*`, "gi");
/** `"otp_secret": 123456`. */
const JSON_SCALAR_FIELD = new RegExp(
	`("(?=[^"\\\\]*${SECRET_NAME})[^"\\\\]*"\\s*:\\s*)(?!["\\s{\\[])[^,}\\]\\s]+`,
	"gi"
);
/** A `Cookie:` / `Authorization:` line as a log prints it: the whole value, to the end of the line. */
const HEADER_LINE =
	/((?<![A-Za-z0-9_.])(?:(?:set-)?cookie|(?:proxy-)?authorization)\s*[:=][ \t]*)(?![ \t])[^\r\n"']+/gi;
/** `password=…` in a form body or a query string, `token: '…'` in a log line. A quoted value is masked whole. */
const PAIR = new RegExp(
	`((?<![A-Za-z0-9_.-])(?=[A-Za-z0-9_.-]*${SECRET_NAME})[A-Za-z0-9_.-]+\\s*[=:]\\s*)(?:"(?:[^"\\\\]|\\\\.)*|'[^']*|[^\\s&"',;}]+)`,
	"gi"
);
const BEARER = /\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/g;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
/** `https://user:password@host`. */
const URL_PASSWORD = /(\/\/[^/\s:@]+:)[^/\s@]+@/g;

/** The quote a masked value opened with, kept so the text around it still reads. */
const opener = (value: string): string => (value.startsWith('"') || value.startsWith("'") ? value.charAt(0) : "");

/**
 * Mask what looks like a credential in app-written text (a request or response body, a URL, a console line): the
 * value of a field named like one (`access_token`, `password`, `client_secret`, `apiKey`, …) in JSON, a form body or
 * a query string, `Bearer` / `Basic` credentials and JWTs. Everything else is left as it is.
 */
export function redactText(text: string): string {
	return text
		.replace(JWT, REDACTED)
		.replace(URL_PASSWORD, `$1${REDACTED}@`)
		.replace(JSON_STRING_FIELD, `$1${REDACTED}`)
		.replace(JSON_SCALAR_FIELD, `$1"${REDACTED}"`)
		.replace(HEADER_LINE, `$1${REDACTED}`)
		.replace(PAIR, (match: string, head: string) => {
			const value = match.slice(head.length);
			return value === REDACTED ? match : `${head}${opener(value)}${REDACTED}`;
		})
		.replace(BEARER, `$1 ${REDACTED}`);
}

function redactHeaders(headers: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(headers).map(([name, value]) => [name, SECRET_HEADER.test(name) ? REDACTED : redactText(value)])
	);
}

/** `entry` as it is written to `network.jsonl`: credential headers masked, bodies and the URL through {@link redactText}. */
export function redactNetworkEntry(entry: NetworkEntry): NetworkEntry {
	const out: NetworkEntry = {
		...entry,
		url: redactText(entry.url),
		requestHeaders: redactHeaders(entry.requestHeaders),
		responseHeaders: redactHeaders(entry.responseHeaders),
	};
	if (entry.requestBody !== undefined) out.requestBody = redactText(entry.requestBody);
	if (entry.responseBody !== undefined) out.responseBody = redactText(entry.responseBody);
	return out;
}

/** `line` as it is written to `console.jsonl`: its text and arguments through {@link redactText}. */
export function redactConsoleLine(line: ConsoleLine): ConsoleLine {
	const out: ConsoleLine = { ...line, text: redactText(line.text) };
	if (line.args !== undefined) out.args = line.args.map(redactText);
	return out;
}
