import { afterEach, describe, expect, test } from "bun:test";
import { type TestContext, testContext } from "../testing";
import { eventsCommand } from "./events";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());
const NOW = 10 * 3_600_000;
function seeded(argv: string[]) {
	const c = testContext(argv, { now: () => NOW });
	c.db.recordEvent({
		at: NOW - 3 * 3_600_000,
		type: "released",
		data: { heldMs: 5 },
		leaseId: "l_old",
		ownerKey: "agent:old",
	});
	c.db.recordEvent({
		at: NOW - 60_000,
		type: "granted",
		data: { platform: "ios", profile: "p", deviceId: "U1", deviceName: "d", action: "boot", waitMs: 2_000 },
		leaseId: "l_new",
		ownerKey: "agent:abc",
	});
	c.db.recordEvent({
		at: NOW - 30_000,
		type: "released",
		data: { heldMs: 7 },
		leaseId: "l_new",
		ownerKey: "agent:abc",
	});
	ctx = c;
	return c;
}
const ids = (c: TestContext) =>
	JSON.parse(c.stdout.join("\n")).events.map((e: { type: string; leaseId: string }) => `${e.type}:${e.leaseId}`);
describe("probe t2", () => {
	test("P1 single type", async () => {
		const c = seeded(["--type", "granted", "--json"]);
		expect(await eventsCommand.run(c)).toBe(0);
		expect(ids(c)).toEqual(["granted:l_new"]);
	});
	test("P2 comma list", async () => {
		const c = seeded(["--type", "granted,released", "--json"]);
		await eventsCommand.run(c);
		expect(ids(c)).toEqual(["released:l_old", "granted:l_new", "released:l_new"]);
	});
	test("P3 combines with --since and --lease", async () => {
		const c = seeded(["--type", "released", "--since", "1h", "--lease", "l_new", "--json"]);
		await eventsCommand.run(c);
		expect(ids(c)).toEqual(["released:l_new"]);
	});
	test("P4 unknown type exits 1 and lists valid types", async () => {
		const c = seeded(["--type", "bogus", "--json"]);
		expect(await eventsCommand.run(c)).toBe(1);
		const all = [...c.stdout, ...c.stderr].join("\n");
		expect(all).toContain("bogus");
		expect(all).toContain("granted");
		expect(all).toContain("released");
	});
	test("P5 combines with --owner", async () => {
		const c = seeded(["--type", "released", "--owner", "old", "--json"]);
		await eventsCommand.run(c);
		expect(ids(c)).toEqual(["released:l_old"]);
	});
});
