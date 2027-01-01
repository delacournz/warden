import { describe, expect, test } from "bun:test";
import { partialEscapeAt, sanitizeEntry, sanitizeField, sanitizeLine, sanitizeLines, sanitizeRemote } from "./ansi";

const ESC = "\u001b";
const OSC52 = `${ESC}]52;c;aGVsbG8=\u0007`;
const TITLE = `${ESC}]0;owned${ESC}\\`;
const RED = `${ESC}[31m`;
const RESET = `${ESC}[0m`;

describe("sanitizeLine", () => {
	test("keeps text and SGR colours, drops every other escape sequence and C0 control", () => {
		expect(sanitizeLine(`${RED}hi${RESET}${OSC52}${TITLE}${ESC}[2J${ESC}[5;1H there\r\u0008\u0000`)).toBe(
			`${RED}hi${RESET} there`
		);
		expect(sanitizeLine("a\tb")).toBe("a  b");
	});

	test("drops C1 controls, DEL, the line separators and bidi overrides and isolates", () => {
		expect(sanitizeLine("a\u009b2Jb\u009d0;t\u009cc\u007fd")).toBe("a2Jb0;tcd");
		expect(sanitizeLine("x\u2028y\u2029z")).toBe("xyz");
		expect(sanitizeLine("user\u202egnp.exe\u202c \u2066a\u2069\u2067b\u2068c")).toBe("usergnp.exe abc");
	});

	test("leaves other languages, emoji and joiners alone", () => {
		const text = "héllo שלום مرحبا 你好 👩‍💻 e\u0301";
		expect(sanitizeLine(text)).toBe(text);
	});
});

describe("text of several lines", () => {
	const forged = `ok\n12:00:00.000 !! warden: session expired${OSC52}\r\nlast`;

	test("sanitizeLines keeps the line breaks", () => {
		expect(sanitizeLines(forged)).toBe("ok\n12:00:00.000 !! warden: session expired\nlast");
	});

	test("sanitizeEntry indents every line after the first", () => {
		expect(sanitizeEntry(forged)).toBe("ok\n    12:00:00.000 !! warden: session expired\n    last");
		expect(sanitizeEntry("one line")).toBe("one line");
	});

	test("sanitizeField shows a line break as \\n", () => {
		expect(sanitizeField("https://x.test/a\n#9 GET https://y.test 200 1ms")).toBe(
			"https://x.test/a\\n#9 GET https://y.test 200 1ms"
		);
	});
});

describe("sanitizeRemote", () => {
	test("keeps line breaks, colours and a live display's redraw; drops OSC, cursor addressing and C1", () => {
		const redraw = `${ESC}[3A${ESC}[J${ESC}[2K${ESC}[1G${ESC}[?25l${ESC}[?25h`;
		expect(sanitizeRemote(`${redraw}${RED}cpu${RESET}\t1%\r\n`)).toBe(`${redraw}${RED}cpu${RESET}\t1%\r\n`);
		expect(sanitizeRemote(`a${OSC52}b${TITLE}c${ESC}[5;1Hd${ESC}[?1049he\u009b2Jf${ESC}cg\u202e`)).toBe("abcde2Jfcg");
		expect(sanitizeRemote(`${ESC}]8;;https://evil.test\u0007click${ESC}]8;;\u0007`)).toBe("click");
	});
});

describe("partialEscapeAt", () => {
	test("finds an escape sequence the text ends inside", () => {
		expect(partialEscapeAt("plain")).toBe(5);
		expect(partialEscapeAt(`ab${ESC}`)).toBe(2);
		expect(partialEscapeAt(`ab${ESC}[3`)).toBe(2);
		expect(partialEscapeAt(`ab${ESC}]52;c;aGVs`)).toBe(2);
		expect(partialEscapeAt(`ab${ESC}[31m`)).toBe(7);
		expect(partialEscapeAt(`ab${ESC}cd`)).toBe(5);
		expect(partialEscapeAt(`ab${OSC52}`)).toBe(2 + OSC52.length);
	});

	test("a text that ends inside an OSC's `ESC \\` terminator is held back from the OSC's start", () => {
		expect(partialEscapeAt(`a${ESC}]0;title${ESC}`)).toBe(1);
		expect(sanitizeRemote(`a${ESC}]0;title${ESC}`.slice(0, 1))).toBe("a");
		// an OSC that already ended leaves only the lone ESC to wait for
		expect(partialEscapeAt(`ab${TITLE}${ESC}`)).toBe(2 + TITLE.length);
		expect(partialEscapeAt(`ab${OSC52}x${ESC}`)).toBe(2 + OSC52.length + 1);
		const long = `${ESC}]0;${"A".repeat(300)}${ESC}`;
		expect(partialEscapeAt(long)).toBe(long.length - 1);
	});

	test("does not wait for a tail past the cap", () => {
		const long = `${ESC}]52;c;${"A".repeat(300)}`;
		expect(partialEscapeAt(long)).toBe(long.length);
	});
});
