import { describe, expect, test } from "bun:test";
import type { ConsoleLine, NetworkEntry } from "./devtools.types";
import { REDACTED, redactConsoleLine, redactNetworkEntry, redactText } from "./redact";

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
