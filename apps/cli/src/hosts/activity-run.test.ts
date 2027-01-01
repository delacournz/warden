import { afterEach, describe, expect, test } from "bun:test";
import { type TestContext, testContext } from "../testing";
import { appendActivity } from "./activity-log";
import { hostLogs } from "./activity-run";

const NOW = 10 * 86_400_000;
const HOUR = 3_600_000;
const ESC = String.fromCharCode(27);

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

function seeded(): TestContext {
	const c = testContext([], { now: () => NOW });
	ctxs.push(c);
	appendActivity(c.env, { kind: "uplink", at: NOW - 30 * HOUR, text: "old line" });
	appendActivity(c.env, { kind: "uplink", at: NOW - 3_000, text: "uplink to relay.example open" });
	appendActivity(c.env, {
		kind: "command",
		at: NOW - 2_000,
		machineId: "160f8be06c",
		user: "sam",
		argv: ["claim", "ios"],
	});
	c.db.recordEvent({
		at: NOW - 1_000,
		type: "released",
		data: { heldMs: 5_000 },
		leaseId: "l_1",
		ownerKey: 'host:["160f8be06c","sam",null]',
	});
	appendActivity(c.env, { kind: "command", at: NOW - 500, argv: ["ls"], refused: `refused: ${ESC}[31mno` });
	return c;
}

const once = { sleep: async () => {}, aborted: () => true };

describe("warden host logs", () => {
	test("merges uplink lines, served commands and lease events by time; the last 24 h by default", async () => {
		const c = seeded();
		expect(await hostLogs(c, {}, once)).toBe(0);
		const lines = c.stdout.join("\n").split("\n");
		expect(lines).toHaveLength(4);
		expect(lines[0]).toContain("uplink to relay.example open");
		expect(lines[1]).toContain("sam@160f8be0");
		expect(lines[1]).toContain("claim ios");
		expect(lines[2]).toContain("released");
		expect(lines[2]).toContain("l_1  sam@160f8be0  held");
		expect(lines[3]).toContain("refused");
		expect(lines[3]).toContain("ls");
	});

	test("nothing a laptop sent reaches the terminal as an escape sequence", async () => {
		const c = seeded();
		await hostLogs(c, {}, once);
		expect(c.stdout.join("\n")).not.toContain(ESC);
	});

	test("--since moves the start; a bad one is an error", async () => {
		const c = seeded();
		await hostLogs(c, { since: "2d", json: true }, once);
		expect(JSON.parse(c.stdout.join("\n")).entries).toHaveLength(5);
		expect(await hostLogs(c, { since: "soon" }, once)).toBe(1);
		expect(c.stderr.join("\n")).toContain("--since");
	});

	test("--json: { entries }, each with its kind", async () => {
		const c = seeded();
		await hostLogs(c, { json: true }, once);
		const { entries } = JSON.parse(c.stdout.join("\n"));
		expect(entries.map((e: { kind: string }) => e.kind)).toEqual(["uplink", "command", "lease", "command"]);
		expect(entries[2].event).toMatchObject({ type: "released", leaseId: "l_1" });
	});

	test("--follow prints only what is new, NDJSON with --json, each entry once", async () => {
		const c = seeded();
		let ticks = 0;
		const deps = {
			sleep: async () => {
				ticks++;
				appendActivity(c.env, { kind: "uplink", at: NOW + ticks * 10, text: `tick ${ticks}` });
				c.db.recordEvent({ at: NOW + ticks * 10 - 5, type: "released", data: { heldMs: 1 }, leaseId: `n${ticks}` });
			},
			aborted: () => ticks >= 2,
		};
		expect(await hostLogs(c, { follow: true, json: true }, deps)).toBe(0);
		const got = c.stdout.map((l) => JSON.parse(l));
		expect(got.map((e) => e.event?.leaseId ?? e.text)).toEqual(["n1", "tick 1", "n2", "tick 2"]);
	});

	test("--follow --since prints the matching history first", async () => {
		const c = seeded();
		await hostLogs(c, { follow: true, since: "1h", json: true }, once);
		expect(c.stdout).toHaveLength(4);
	});

	test("nothing recorded: says so, exit 0", async () => {
		const c = testContext([], { now: () => NOW });
		ctxs.push(c);
		expect(await hostLogs(c, {}, once)).toBe(0);
		expect(c.stdout.join("\n")).toContain("no activity");
	});
});
