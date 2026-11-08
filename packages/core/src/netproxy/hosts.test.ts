import { describe, expect, test } from "bun:test";
import { hostRemapSchema, resolveHostTargets, resolverFor } from "./hosts";

describe("resolveHostTargets", () => {
	test("{port} is the first leased port", () => {
		const out = resolveHostTargets({ "api.example.com": "127.0.0.1:{port}" }, { WARDEN_PORT_0: "4599" });
		expect(out).toEqual({ success: true, data: { "api.example.com": { host: "127.0.0.1", port: 4599 } } });
	});

	test("$WARDEN_PORT_<i> picks the i-th leased port", () => {
		const out = resolveHostTargets(
			{ "a.example.com": "localhost:$WARDEN_PORT_1", "b.example.com": `localhost:$${"{"}WARDEN_PORT_0}` },
			{ WARDEN_PORT_0: "4000", WARDEN_PORT_1: "4001" }
		);
		expect(out).toEqual({
			success: true,
			data: { "a.example.com": { host: "localhost", port: 4001 }, "b.example.com": { host: "localhost", port: 4000 } },
		});
	});

	test("WARDEN_PORT is the fallback for {port}", () => {
		const out = resolveHostTargets({ "a.example.com": "127.0.0.1:{port}" }, { WARDEN_PORT: "4100" });
		expect(out.success && out.data["a.example.com"]).toEqual({ host: "127.0.0.1", port: 4100 });
	});

	test("a placeholder with no leased port is an error naming the host", () => {
		const out = resolveHostTargets({ "a.example.com": "127.0.0.1:{port}" }, {});
		expect(out.success).toBe(false);
		if (!out.success) expect(out.error).toContain("a.example.com");
	});
});

describe("hostRemapSchema", () => {
	const parse = (value: unknown) => hostRemapSchema.safeParse(value);

	test("accepts hostnames, globs and port placeholders", () => {
		expect(
			parse({ "api.example.com": "127.0.0.1:4599", "*.example.org": "127.0.0.1:{port}", x: "h:$WARDEN_PORT_2" }).success
		).toBe(true);
	});

	test.each([
		["no port", "127.0.0.1"],
		["port 0", "127.0.0.1:0"],
		["port too large", "127.0.0.1:70000"],
		["empty host", ":4599"],
		["scheme", "http://127.0.0.1:4599"],
		["space", "127.0.0.1 :4599"],
		["non-numeric port", "127.0.0.1:abc"],
	])("rejects a value with %s", (_name, value) => {
		expect(parse({ "api.example.com": value }).success).toBe(false);
	});

	test.each([
		["scheme", "https://api.example.com"],
		["port", "api.example.com:443"],
		["path", "api.example.com/v1"],
		["empty", ""],
		["space", "api example.com"],
	])("rejects a key with %s", (_name, key) => {
		expect(parse({ [key]: "127.0.0.1:4599" }).success).toBe(false);
	});
});

describe("resolverFor", () => {
	const resolve = resolverFor({
		"api.example.com": { host: "127.0.0.1", port: 4599 },
		"*.example.org": { host: "127.0.0.1", port: 4600 },
	});

	test("an exact host maps to its target, whatever the requested port", () => {
		expect(resolve("api.example.com", 443)).toEqual({ host: "127.0.0.1", port: 4599 });
		expect(resolve("api.example.com", 80)).toEqual({ host: "127.0.0.1", port: 4599 });
	});

	test("a glob matches subdomains, case-insensitively", () => {
		expect(resolve("auth.Example.org", 443)).toEqual({ host: "127.0.0.1", port: 4600 });
	});

	test("an unlisted host is left as requested", () => {
		expect(resolve("other.example.net", 443)).toEqual({ host: "other.example.net", port: 443 });
	});

	test("the first matching entry wins", () => {
		const first = resolverFor({ "*.example.org": { host: "h1", port: 1 }, "a.example.org": { host: "h2", port: 2 } });
		expect(first("a.example.org", 443)).toEqual({ host: "h1", port: 1 });
	});
});
