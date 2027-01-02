import { describe, expect, test } from "bun:test";
import type { ConsoleLine, NetworkEntry } from "./devtools.types";
import { REDACTED, redactConsoleLine, redactLines, redactNetworkEntry, redactText } from "./redact";

const entry = (over: Partial<NetworkEntry>): NetworkEntry => ({
	id: 1,
	ts: 1,
	method: "POST",
	url: "https://api.test/login",
	status: 200,
	durationMs: 3,
	requestHeaders: {},
	responseHeaders: {},
	...over,
});

describe("redactNetworkEntry", () => {
	test("credential headers lose their values, the others stay", () => {
		const out = redactNetworkEntry(
			entry({
				requestHeaders: {
					authorization: "Bearer sk-live-1234567890",
					"Proxy-Authorization": "Basic dXNlcjpwYXNz",
					cookie: "sid=s3cr3t",
					"x-api-key": "k-123",
					"x-csrf-token": "t-456",
					"x-amz-security-token": "amz-789",
					"content-type": "application/json",
				},
				responseHeaders: { "set-cookie": "sid=n3w; HttpOnly", "x-session-id": "sess-1", etag: 'W/"1"' },
			})
		);
		expect(out.requestHeaders).toEqual({
			authorization: REDACTED,
			"Proxy-Authorization": REDACTED,
			cookie: REDACTED,
			"x-api-key": REDACTED,
			"x-csrf-token": REDACTED,
			"x-amz-security-token": REDACTED,
			"content-type": "application/json",
		});
		expect(out.responseHeaders).toEqual({ "set-cookie": REDACTED, "x-session-id": REDACTED, etag: 'W/"1"' });
	});

	test("token-looking fields in a JSON or form body are masked, the rest of the body stays", () => {
		const out = redactNetworkEntry(
			entry({
				requestBody: "grant_type=password&username=ada&password=hunter2&client_secret=cs-1",
				responseBody: JSON.stringify({ access_token: "at-123", refreshToken: "rt-456", expires_in: 3600, user: "ada" }),
			})
		);
		expect(out.requestBody).toBe(`grant_type=password&username=ada&password=${REDACTED}&client_secret=${REDACTED}`);
		expect(JSON.parse(out.responseBody ?? "")).toEqual({
			access_token: REDACTED,
			refreshToken: REDACTED,
			expires_in: 3600,
			user: "ada",
		});
	});

	test("a secret in the URL's query is masked", () => {
		const out = redactNetworkEntry(entry({ url: "https://api.test/cb?code=1&access_token=at-123&page=2#x" }));
		expect(out.url).toBe(`https://api.test/cb?code=1&access_token=${REDACTED}&page=2#x`);
	});

	test("the entry keeps its fields and the input is not changed", () => {
		const input = entry({ requestHeaders: { authorization: "Bearer abcdefgh12345" }, responseBodyTruncated: true });
		const out = redactNetworkEntry(input);
		expect(Object.keys(out)).toEqual(Object.keys(input));
		expect(input.requestHeaders.authorization).toBe("Bearer abcdefgh12345");
		expect(out.requestBody).toBeUndefined();
	});
});

describe("redactNetworkEntry error", () => {
	test("a failed request's error is masked too", () => {
		const out = redactNetworkEntry(entry({ status: 0, error: "cannot reach https://api.test/?access_token=fake-abc" }));
		expect(out.error).toBe(`cannot reach https://api.test/?access_token=${REDACTED}`);
	});
});

describe("redactText", () => {
	test("bearer tokens, basic credentials and JWTs are masked wherever they stand", () => {
		const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
		expect(redactText(`signed in, token ${jwt} ok`)).toBe(`signed in, token ${REDACTED} ok`);
		expect(redactText("sent Authorization: Bearer abc.def-123456 to api")).not.toContain("abc.def-123456");
		expect(redactText("headers { authorization: 'Basic dXNlcjpwYXNz' }")).not.toContain("dXNlcjpwYXNz");
		expect(redactText("Bearer abcdefgh12345678")).toBe(`Bearer ${REDACTED}`);
	});

	test("a body cut mid-value and a number value are masked too", () => {
		expect(redactText('{"password":"hunter2 and the rest was cu')).toBe(`{"password":"${REDACTED}`);
		expect(redactText('{"otp_secret": 123456, "n": 1}')).toBe(`{"otp_secret": "${REDACTED}", "n": 1}`);
		expect(redactText('{"token":"a\\"b","n":1}')).toBe(`{"token":"${REDACTED}","n":1}`);
	});

	test("a Bearer credential after a credential field is masked whole", () => {
		expect(redactText("x-auth-token: Bearer opaqueabc12345")).toBe(`x-auth-token: ${REDACTED}`);
	});

	test("ordinary text is unchanged", () => {
		const text = 'render Home {"items":3,"author":"ada","keyboard":"shown"} in 12ms';
		expect(redactText(text)).toBe(text);
	});
});

describe("redactText on source locations", () => {
	test("a source file named like a credential is not a label: its position and message stay", () => {
		for (const text of [
			"SyntaxError: /app/src/auth.ts: Unexpected token (12:20)",
			"    at signIn (src/auth.ts:12:5)",
			"    at read (/app/src/password-input.test.tsx:7:1)",
			"    at com.acme.AuthManager.refresh(AuthManager.java:123)",
			"AuthClient.swift:44 started",
		]) {
			expect(redactText(text)).toBe(text);
		}
	});

	test("a credential beside one, or under a dotted name, is still masked", () => {
		expect(redactText("src/auth.ts:12:5 token=fake-abc")).toBe(`src/auth.ts:12:5 token=${REDACTED}`);
		expect(redactText("auth.token: fake-abc")).toBe(`auth.token: ${REDACTED}`);
		expect(redactText("auth.ts=fake-abc")).toBe(`auth.ts=${REDACTED}`);
	});
});

describe("redactText on JSON inside a string", () => {
	test("a field whose quotes are escaped is masked, the text around it stays", () => {
		const inner = JSON.stringify({ password: "fake-abc", n: 1, access_token: "fake-def" });
		expect(redactText(`{body: ${JSON.stringify(inner)}}`)).toBe(
			`{body: ${JSON.stringify(JSON.stringify({ password: REDACTED, n: 1, access_token: REDACTED }))}}`
		);
		const twice = JSON.stringify(JSON.stringify(inner));
		expect(redactText(twice)).not.toContain("fake-");
	});

	test("a pair with an escaped quoted value is masked whole", () => {
		expect(redactText('"token: \\"fake-abc def\\" end"')).toBe(`"token: \\"${REDACTED}\\" end"`);
	});
});

describe("redactText on long runs", () => {
	test("a megabyte of backslashes takes linear time", () => {
		const text = "\\".repeat(1_000_000);
		const began = performance.now();
		expect(redactText(text)).toBe(text);
		expect(redactText(`token=\\"fake-abc${text}`)).not.toContain("fake-abc");
		// quadratic matching takes minutes here
		expect(performance.now() - began).toBeLessThan(2_000);
	}, 10_000);
});

describe("redactLines", () => {
	test("masks each line on its own: an unclosed quote does not swallow the lines after it", () => {
		expect(redactLines('a token: "fake-abc\nsecond "line"\npassword=fake-def')).toBe(
			`a token: "${REDACTED}\nsecond "line"\npassword=${REDACTED}`
		);
	});
});

describe("masking twice", () => {
	test("gives the same text as masking once", () => {
		for (const text of [
			"Authorization: Bearer fake-abcdefgh",
			'{"token":"fake-abc","otp": 123456}',
			"password=fake-abc&x=1",
			"https://me:fake-pass@api.test/",
			"token: 'fake-abc' end",
			'token: "fake-abc" end',
			"sent Bearer fake-abcdefgh",
		]) {
			expect(redactText(redactText(text))).toBe(redactText(text));
		}
	});
});

describe("redactConsoleLine", () => {
	test("text and args are masked; level, kind, source and stack stay", () => {
		const line: ConsoleLine = {
			ts: 5,
			level: "info",
			kind: "console",
			text: "login ok token=at-123456",
			args: ["login ok", "token=at-123456"],
			source: { url: "http://localhost:8081/index.bundle", line: 1, col: 2 },
		};
		expect(redactConsoleLine(line)).toEqual({
			...line,
			text: `login ok token=${REDACTED}`,
			args: ["login ok", `token=${REDACTED}`],
		});
	});

	test("a value logged after its label, as its own argument, is masked in text and args", () => {
		const log = (text: string, args: string[]): ConsoleLine => ({ ts: 1, level: "info", kind: "console", text, args });
		const masked = (text: string, args: string[]) => {
			const out = redactConsoleLine(log(text, args));
			return [out.text, out.args];
		};
		expect(masked("token: tok-999888777", ["token:", "tok-999888777"])).toEqual([
			`token: ${REDACTED}`,
			["token:", REDACTED],
		]);
		expect(masked("Cookie: sid=abc", ["Cookie:", "sid=abc"])).toEqual([`Cookie: ${REDACTED}`, ["Cookie:", REDACTED]]);
		expect(masked("token=tok-1", ["token=%s", "tok-1"])).toEqual([
			`token=${REDACTED}`,
			[`token=${REDACTED}`, REDACTED],
		]);
		expect(masked("password hunter2", ["password", "hunter2"])).toEqual([
			`password ${REDACTED}`,
			["password", REDACTED],
		]);
		expect(masked("user ada access token: at-1 done", ["user %s access token: %s", "ada", "at-1", "done"])).toEqual([
			`user ada access token: ${REDACTED} done`,
			[`user %s access token: ${REDACTED}`, "ada", REDACTED, "done"],
		]);
	});

	test("a styled format string and a label after the last placeholder still mask the value", () => {
		const styled = redactConsoleLine({
			ts: 1,
			level: "info",
			kind: "console",
			text: "Auth token: tok-1",
			args: ["%cAuth token: %s", "color:red", "tok-1"],
		});
		expect(styled.args?.[1]).toBe("color:red");
		expect(styled.args?.[2]).toBe(REDACTED);
		const trailing = redactConsoleLine({
			ts: 1,
			level: "info",
			kind: "console",
			text: "user ada token: tok-2",
			args: ["user %s token:", "ada", "tok-2"],
		});
		expect(trailing.args).toEqual(["user %s token:", "ada", REDACTED]);
		expect(trailing.text).toBe(`user ada token: ${REDACTED}`);
	});

	test("an argument after an ordinary one is left as it is", () => {
		const line: ConsoleLine = {
			ts: 1,
			level: "info",
			kind: "console",
			text: "render Home 3",
			args: ["render", "Home", "3"],
		};
		expect(redactConsoleLine(line)).toEqual(line);
	});
});

describe("text that only reads like a credential", () => {
	test("an error's name is not a field, and its message stays readable", () => {
		for (const text of [
			"AuthApiError: Invalid login credentials",
			"[AuthApiError: Invalid login credentials]",
			"AuthSessionMissingError: Auth session missing!",
			"TokenExpiredException: expired at noon",
		])
			expect(redactText(text)).toBe(text);
	});

	test("a flag or an unset value is not a secret", () => {
		for (const text of [
			"isAuthenticated: false",
			"isAuthenticated=true&next=home",
			"{ isAuthenticated: false, token: null }",
			"(token: undefined)",
			'{"isAuthenticated":false,"token":null,"hasPassword": true}',
		])
			expect(redactText(text)).toBe(text);
	});

	test("a real credential beside them, or one that starts like them, is still masked", () => {
		expect(redactText("AuthApiError: bad token=fake-0001")).toBe(`AuthApiError: bad token=${REDACTED}`);
		expect(redactText("AuthApiError: Bearer fake-bearer-0001")).toBe(`AuthApiError: Bearer ${REDACTED}`);
		expect(redactText("password=true-story")).toBe(`password=${REDACTED}`);
		expect(redactText("token: nullable0001")).toBe(`token: ${REDACTED}`);
		expect(redactText('{"token":false0001}')).toBe(`{"token":"${REDACTED}"}`);
		expect(redactText("isAuthenticated: false, password: fake-0001")).toBe(
			`isAuthenticated: false, password: ${REDACTED}`
		);
	});

	test("the same holds for console arguments", () => {
		const line = (args: string[]): ConsoleLine => ({
			ts: 1,
			level: "log",
			kind: "console",
			text: args.join(" "),
			args,
		});
		for (const args of [
			["AuthApiError:", "Invalid login credentials"],
			["isAuthenticated:", "false"],
			["token:", "undefined"],
		])
			expect(redactConsoleLine(line(args))).toEqual(line(args));
		expect(redactConsoleLine(line(["token:", "false0001"])).args).toEqual(["token:", REDACTED]);
	});
});

describe("coloured text", () => {
	const green = (text: string) => `\u001b[32m${text}\u001b[39m`;

	test("a colour code between a name and its value does not uncover the value", () => {
		expect(redactLines(`token: ${green("'fake-0001'")}`)).toBe(`token: '${REDACTED}'`);
		expect(redactText(`${green("password")}=${green("fake-0001")}`)).toBe(`password=${REDACTED}`);
	});

	test("lines with nothing to mask keep their colours", () => {
		const text = `${green("LOG")} ready\ntoken: ${green("fake-0001")}`;
		expect(redactLines(text)).toBe(`${green("LOG")} ready\ntoken: ${REDACTED}`);
	});
});
