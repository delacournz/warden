import { describe, expect, test } from "bun:test";
import { specSource } from "./source";

const from = (...args: string[]) => {
	const r = specSource(args);
	return r.success ? r.data : `error: ${r.error}`;
};

describe("specSource", () => {
	test("production by default", () => {
		expect(from()).toBe("https://api.warden.co.nz/openapi/cli.json");
	});

	test("--staging and --local [port] pick another server", () => {
		expect(from("--staging")).toBe("https://api.staging.warden.co.nz/openapi/cli.json");
		expect(from("--local")).toBe("http://localhost:3010/openapi/cli.json");
		expect(from("--local", "3055")).toBe("http://localhost:3055/openapi/cli.json");
	});

	test("a URL or a file is taken as given", () => {
		expect(from("https://api.test/spec.json")).toBe("https://api.test/spec.json");
		expect(from("openapi/other.json")).toBe("openapi/other.json");
	});

	test("anything else is refused, never read as production", () => {
		for (const args of [
			["--stagin"],
			["--staging", "--local"],
			["--staging", "https://api.test/spec.json"],
			["--local", "0"],
			["--local", "70000"],
			["--local", "abc"],
			["--local", "3010", "3011"],
			["a.json", "b.json"],
			[""],
		]) {
			expect(from(...args)).toStartWith("error: usage: spec:pull");
		}
	});
});
