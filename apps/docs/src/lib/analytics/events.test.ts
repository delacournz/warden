import { describe, expect, test } from "bun:test";
import { classifyLink, eventPayload, firstLine, MAX_TEXT, shortText } from "./events";

const PAGE = "https://warden.co.nz/docs/quickstart";

describe("classifyLink", () => {
	test("calls a link to another host outbound, with its full URL", () => {
		expect(classifyLink("https://github.com/delacournz/warden", PAGE)).toEqual({
			kind: "outbound",
			url: "https://github.com/delacournz/warden",
		});
	});

	test("calls a same-origin link to a file a download, by path", () => {
		expect(classifyLink("/llms.txt", PAGE)).toEqual({ kind: "download", file: "/llms.txt" });
		expect(classifyLink("/docs/quickstart.md", PAGE)).toEqual({ kind: "download", file: "/docs/quickstart.md" });
		expect(classifyLink("https://warden.co.nz/llms-full.txt?x=1", PAGE)).toEqual({
			kind: "download",
			file: "/llms-full.txt",
		});
	});

	test("calls any other same-origin link navigation, keeping the fragment and dropping the query", () => {
		expect(classifyLink("/docs/reference/cli", PAGE)).toEqual({ kind: "navigate", to: "/docs/reference/cli" });
		expect(classifyLink("#claim", PAGE)).toEqual({ kind: "navigate", to: "/docs/quickstart#claim" });
		expect(classifyLink("/docs/e2e?x=1#run", PAGE)).toEqual({ kind: "navigate", to: "/docs/e2e#run" });
	});

	test("ignores non-http schemes and an href that is not a URL at all", () => {
		expect(classifyLink("mailto:someone@example.com", PAGE)).toBeNull();
		expect(classifyLink("http://", PAGE)).toBeNull();
	});
});

describe("eventPayload", () => {
	test("splits an event into a name and data", () => {
		expect(eventPayload({ name: "copy", what: "markdown" })).toEqual({ name: "copy", data: { what: "markdown" } });
		expect(eventPayload({ name: "search", query: "claim", results: 3 })).toEqual({
			name: "search",
			data: { query: "claim", results: 3 },
		});
	});
});

describe("shortText / firstLine", () => {
	test("collapses whitespace and cuts to the cap", () => {
		expect(shortText("  Get\n  started  ")).toBe("Get started");
		expect(shortText("x".repeat(200))).toHaveLength(MAX_TEXT);
		expect(shortText(null)).toBe("");
	});

	test("takes the first non-blank line", () => {
		expect(firstLine("\n\n  warden claim ios --json\nwarden ui open")).toBe("warden claim ios --json");
		expect(firstLine("")).toBe("");
	});
});
