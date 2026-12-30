import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type TestContext, testContext } from "../testing";
import { type ActivityEntry, activityLogPath, appendActivity, readActivity, servedCommand } from "./activity-log";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

function env() {
	const c = testContext([]);
	ctxs.push(c);
	return c.env;
}

const uplink = (at: number): ActivityEntry => ({ kind: "uplink", at, text: `line ${at}` });
const ats = (entries: readonly ActivityEntry[]) => entries.map((e) => e.at);

describe("appendActivity", () => {
	test("makes the file readable by its user only and appends one line per entry", () => {
		const e = env();
		appendActivity(e, uplink(1));
		appendActivity(e, uplink(2));
		expect(statSync(activityLogPath(e)).mode & 0o777).toBe(0o600);
		expect(readFileSync(activityLogPath(e), "utf8").trim().split("\n")).toHaveLength(2);
	});

	test("past the size cap the file moves to .1, so at most two files are kept", () => {
		const e = env();
		for (let at = 1; at <= 20; at++) appendActivity(e, uplink(at), 100);
		const path = activityLogPath(e);
		expect(statSync(path).size).toBeLessThan(200);
		expect(statSync(`${path}.1`).size).toBeLessThan(200);
		expect(ats(readActivity(e).entries).at(-1)).toBe(20);
	});

	test("another process rotating now: the entry is still written", () => {
		const e = env();
		appendActivity(e, uplink(1), 10);
		writeFileSync(`${activityLogPath(e)}.lock`, "");
		appendActivity(e, uplink(2), 10);
		expect(ats(readActivity(e).entries)).toEqual([1, 2]);
	});

	test("a lock left by a process that died is cleared once it is stale by the writer's clock", () => {
		const e = env();
		const path = activityLogPath(e);
		const lock = `${path}.lock`;
		appendActivity(e, uplink(1), 10);
		writeFileSync(lock, "");
		const left = statSync(lock).mtimeMs;
		appendActivity(e, uplink(left + 9_000), 10);
		expect(existsSync(lock)).toBe(true);
		appendActivity(e, uplink(left + 11_000), 10);
		expect(existsSync(lock)).toBe(false);
		expect(existsSync(`${path}.1`)).toBe(false);
		appendActivity(e, uplink(left + 11_001), 10);
		expect(existsSync(`${path}.1`)).toBe(true);
		expect(readActivity(e).entries).toHaveLength(4);
	});

	test("a home that cannot be written never throws", () => {
		const e = env();
		writeFileSync(dirname(activityLogPath(e)), "a file, not a directory");
		expect(() => appendActivity(e, uplink(1))).not.toThrow();
	});
});

describe("readActivity", () => {
	test("no file: nothing, and a later first entry is read", () => {
		const e = env();
		const first = readActivity(e);
		expect(first.entries).toEqual([]);
		appendActivity(e, uplink(1));
		expect(ats(readActivity(e, first.cursor).entries)).toEqual([1]);
	});

	test("the cursor gives only what is new, each entry once, across a rotation", () => {
		const e = env();
		const seen: number[] = [];
		let cursor = readActivity(e).cursor;
		for (let at = 1; at <= 30; at++) {
			appendActivity(e, uplink(at), 150);
			if (at % 2 === 0) {
				const got = readActivity(e, cursor);
				cursor = got.cursor;
				seen.push(...ats(got.entries));
			}
		}
		expect(seen).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
	});

	test("a half-written line waits for its end; lines that are not entries are skipped", () => {
		const e = env();
		const path = activityLogPath(e);
		mkdirSync(dirname(path));
		const line = JSON.stringify(uplink(1));
		writeFileSync(path, `junk\n{"kind":"other","at":1}\n{"kind":"command","at":1,"argv":[3]}\n${line.slice(0, 10)}`);
		const first = readActivity(e);
		expect(first.entries).toEqual([]);
		appendFileSync(path, `${line.slice(10)}\n`);
		expect(ats(readActivity(e, first.cursor).entries)).toEqual([1]);
	});
});

describe("servedCommand", () => {
	const owner = { machineId: "m1", user: "chris", org: "o1" };

	test("keeps who ran what and why it was refused", () => {
		expect(servedCommand(5, owner, ["claim", "ios"])).toEqual({
			kind: "command",
			at: 5,
			machineId: "m1",
			user: "chris",
			org: "o1",
			argv: ["claim", "ios"],
		});
		expect(servedCommand(5, undefined, ["ls"], "refused: no")).toEqual({
			kind: "command",
			at: 5,
			argv: ["ls"],
			refused: "refused: no",
		});
	});

	test("hides secret flag values and caps a huge argv", () => {
		const secret = servedCommand(1, owner, ["__device-stream", "--ice-servers", '[{"credential":"hunter2"}]']);
		expect(JSON.stringify(secret)).not.toContain("hunter2");
		const words = Array.from({ length: 5_000 }, () => "x".repeat(50));
		expect(JSON.stringify(servedCommand(1, owner, words, "y".repeat(90_000))).length).toBeLessThan(6_000);
		expect(JSON.stringify(servedCommand(1, owner, ["z".repeat(90_000)])).length).toBeLessThan(6_000);
	});
});
