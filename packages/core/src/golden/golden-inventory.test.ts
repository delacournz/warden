import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { Store } from "../store";
import { goldenKey, goldenName, wipName } from "./golden";
import { type FakeSim, fakeHost, IPHONE_17, RUNTIME_BUILD, RUNTIME_ID } from "./golden.testing";
import { readGoldenInventory } from "./golden-inventory";
import type { GoldenDeps } from "./ios-golden";

/** Never read: an inventory takes no lock. */
const store = new Store(new Database(":memory:"));
afterAll(() => store.close());

const KEY = goldenKey({
	xcodeBuild: "17F113",
	runtimeId: RUNTIME_ID,
	runtimeBuild: RUNTIME_BUILD,
	deviceType: IPHONE_17,
});

async function read(sims: FakeSim[]) {
	const host = fakeHost({ sims });
	const deps: GoldenDeps = {
		exec: host.exec,
		store,
		owner: { kind: "agent", sessionId: "s", cwd: "/" },
		pid: process.pid,
		env: { HOME: "/Users/me" },
		now: () => 0,
		pidAlive: () => true,
		sleep: async () => {},
	};
	const inventory = await readGoldenInventory(deps);
	if (!inventory.success) throw new Error(inventory.error);
	return { ...inventory.data, host };
}

const sim = (name: string, over: Partial<FakeSim> = {}): FakeSim => ({
	udid: `U-${name}`,
	name,
	state: "Shutdown",
	...over,
});

describe("readGoldenInventory", () => {
	test("lists the iPhones and iPads the installed iOS takes, with its version", async () => {
		const { models } = await read([]);
		expect(models).toContainEqual({ profile: "iphone-17", name: "iPhone 17", os: "26.5" });
		expect(models.every((model) => /^(iPhone|iPad)/.test(model.name))).toBe(true);
	});

	test("a current golden is created", async () => {
		expect((await read([sim(goldenName("iphone-17", KEY))])).created).toEqual(["iphone-17"]);
	});

	test.each([
		["half built", sim(wipName("iphone-17", KEY))],
		["outdated", sim(goldenName("iphone-17", "0123456789"))],
		["unavailable", sim(goldenName("iphone-17", KEY), { isAvailable: false })],
		["not a golden", sim("iPhone 17")],
	])("one that is %s is not", async (_, other) => {
		expect((await read([other])).created).toEqual([]);
	});

	test("changes nothing on the machine", async () => {
		const { host } = await read([sim(goldenName("iphone-17", "0123456789")), sim(wipName("iphone-17", KEY))]);
		expect(host.sims).toHaveLength(2);
		const verbs = host.calls.filter((call) => call[1] === "simctl").map((call) => call[2]);
		expect(new Set(verbs)).toEqual(new Set(["list"]));
	});
});
