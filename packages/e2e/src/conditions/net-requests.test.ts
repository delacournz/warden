import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNetRequestDrain } from "./net-requests";

let dir: string;
let log: string;
let results: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "warden-netreq-"));
	log = join(dir, "lease.requests.jsonl");
	results = join(dir, "out", "results.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const request = (path: string, status = 200) =>
	`${JSON.stringify({ kind: "request", host: "api.example.com", method: "GET", path, status, ms: 7 })}\n`;
const lines = () =>
	readFileSync(results, "utf8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l));

describe("createNetRequestDrain", () => {
	test("copies each new request line into results.jsonl as a net-request event, once", () => {
		const drain = createNetRequestDrain({ logPath: log, resultsPath: results, now: () => 1234 });
		writeFileSync(log, request("/a") + request("/b", 503));
		drain();
		drain();
		appendFileSync(log, request("/c"));
		drain();
		expect(lines()).toEqual([
			{ type: "net-request", host: "api.example.com", method: "GET", path: "/a", status: 200, ms: 7, at: 1234 },
			{ type: "net-request", host: "api.example.com", method: "GET", path: "/b", status: 503, ms: 7, at: 1234 },
			{ type: "net-request", host: "api.example.com", method: "GET", path: "/c", status: 200, ms: 7, at: 1234 },
		]);
	});

	test("no log, nothing written; a half-written last line waits for its newline", () => {
		const drain = createNetRequestDrain({ logPath: log, resultsPath: results, now: () => 1 });
		drain();
		writeFileSync(log, `${request("/a")}{"kind":"request","host":"x"`);
		drain();
		expect(lines()).toHaveLength(1);
		appendFileSync(log, `,"method":"GET","path":"/b","status":200,"ms":1}\n`);
		drain();
		expect(lines().map((l) => l.path)).toEqual(["/a", "/b"]);
	});

	test("anything but a well-formed request line is dropped, and extra fields are never copied", () => {
		const drain = createNetRequestDrain({ logPath: log, resultsPath: results, now: () => 1 });
		writeFileSync(
			log,
			`not json\n{"kind":"fault"}\n${JSON.stringify({ kind: "request", host: "h", method: "GET", path: "/p", status: 200, ms: 1, authorization: "Bearer x" })}\n`
		);
		drain();
		const [only] = lines();
		expect(only).toEqual({ type: "net-request", host: "h", method: "GET", path: "/p", status: 200, ms: 1, at: 1 });
	});

	test("the proxy log being replaced (shorter file) starts over", () => {
		const drain = createNetRequestDrain({ logPath: log, resultsPath: results, now: () => 1 });
		writeFileSync(log, request("/aaaaaaaaaaaaaaaa") + request("/bbbbbbbbbbbbbbbb"));
		drain();
		writeFileSync(log, request("/c"));
		drain();
		expect(lines().map((l) => l.path)).toEqual(["/aaaaaaaaaaaaaaaa", "/bbbbbbbbbbbbbbbb", "/c"]);
	});
});
