import { describe, expect, test } from "bun:test";
import { REDACTED, redactLines } from "@delacour/warden-e2e/devtools/redact";
import { createLineMasker, MAX_LINE } from "./metro-mask";

const JWT = "eyJmYWtl.eyJmYWtl.ZmFrZQ";

/** A masker whose hold timer fires only when `pause()` is called. */
function masker(redact: (text: string) => string = redactLines) {
	const shown: string[] = [];
	let due: (() => void) | undefined;
	const m = createLineMasker(redact, (chunk) => shown.push(new TextDecoder().decode(chunk)), {
		after: (_ms, run) => {
			due = run;
			return () => {
				due = undefined;
			};
		},
	});
	return {
		write: (text: string) => m.write(new TextEncoder().encode(text)),
		bytes: (chunk: Uint8Array) => m.write(chunk),
		end: () => m.end(),
		pause: () => {
			const run = due;
			due = undefined;
			run?.();
		},
		waiting: () => due !== undefined,
		shown: () => shown.join(""),
	};
}

describe("createLineMasker", () => {
	test("whole lines go out at once, credentials masked", () => {
		const m = masker();
		m.write("LOG ready\nLOG password=fake-0001\n");
		expect(m.shown()).toBe(`LOG ready\nLOG password=${REDACTED}\n`);
		expect(m.waiting()).toBe(false);
	});

	test("a secret split between chunks is masked, wherever the split falls", () => {
		const line = `LOG a {"password":"fake-0001"} Bearer fake-bearer-0001 ${JWT} https://u:fake-0001@h/ end\n`;
		for (let at = 1; at < line.length; at++) {
			const m = masker();
			m.write(line.slice(0, at));
			m.write(line.slice(at));
			expect(m.shown()).toBe(redactLines(line));
		}
	});

	test("an unfinished line is shown after the hold, and its rest follows without repeating it", () => {
		const m = masker();
		m.write("Use port 8082 instead? ");
		expect(m.shown()).toBe("");
		m.pause();
		expect(m.shown()).toBe("Use port 8082 instead? ");
		m.write("yes\n");
		expect(m.shown()).toBe("Use port 8082 instead? yes\n");
	});

	test("a pause in the middle of a secret shows none of its characters, wherever it falls", () => {
		for (const line of [
			"LOG password=fake-0001 end\n",
			'LOG {"token":"fake-0001"} end\n',
			"LOG Bearer fake-bearer-0001 end\n",
			`LOG ${JWT} end\n`,
			"LOG https://user:fake-0001@host/ end\n",
		]) {
			for (let at = 1; at < line.length; at++) {
				const m = masker();
				m.write(line.slice(0, at));
				m.pause();
				m.write(line.slice(at));
				expect(m.shown()).not.toMatch(/fak|eyJ/);
				// what it showed early may not fit the finished line: then the line is printed again, whole
				expect(m.shown().endsWith(redactLines(line)) || m.shown() === redactLines(line)).toBe(true);
			}
		}
	});

	test("the end shows what is left of an unfinished line, masked", () => {
		const m = masker();
		m.write("LOG token: fake-0001");
		m.end();
		expect(m.shown()).toBe(`LOG token: ${REDACTED}`);
		expect(m.waiting()).toBe(false);
		m.end();
		expect(m.shown()).toBe(`LOG token: ${REDACTED}`);
	});

	test("a character split between chunks survives, and carriage returns are kept", () => {
		const m = masker();
		const bytes = new TextEncoder().encode("10%\r20% ✓\r\n");
		for (const byte of bytes) m.bytes(new Uint8Array([byte]));
		expect(m.shown()).toBe("10%\r20% ✓\r\n");
	});

	test("a line without an end is cut instead of held in memory, and the next line is shown", () => {
		const m = masker();
		m.write("x".repeat(MAX_LINE + 1));
		m.write("password=fake-0001".repeat(10));
		m.write("\nLOG next\n");
		expect(m.shown()).not.toContain("fake-0001");
		expect(m.shown()).toContain("line cut");
		expect(m.shown().endsWith("\nLOG next\n")).toBe(true);
	});
});
