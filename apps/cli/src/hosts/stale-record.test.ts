import { afterEach, describe, expect, test } from "bun:test";
import { type HostRecord, listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import { err, ok } from "@delacour/warden-types/result";
import { type TestContext, testContext } from "../testing";
import { explainNoAccess } from "./stale-record";

const API = "https://api.warden.test";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

const record = (name: string, hostId = "h-old"): HostRecord => ({
	name,
	ssh: { hostname: "relay" },
	relay: { apiUrl: API, hostId, relayUrl: "wss://relay.warden.test" },
	addedAt: 1,
});

const NO_ACCESS = { kind: "no-access" } as const;

type Input = Parameters<typeof explainNoAccess>[1];

function setup(runners: Array<{ id: string; name: string }>, more: Partial<Input> = {}) {
	const c = testContext([]);
	ctx = c;
	putHost(c.db, record("mini"));
	let calls = 0;
	const explain = (over: Partial<Input> = {}) =>
		explainNoAccess(c.db, {
			name: "mini",
			runner: { apiUrl: API, hostId: "h-old" },
			sessionApiUrl: API,
			pinned: {},
			active: {},
			listRunners: async () => {
				calls++;
				return ok(runners);
			},
			...more,
			...over,
		});
	return { db: c.db, explain, calls: () => calls };
}

describe("explainNoAccess: the runner a host record points to is gone", () => {
	test("one runner has the record's name now: says so, and the record is not moved", async () => {
		const { db, explain } = setup([{ id: "h-new", name: "mini" }]);
		expect(await explain()).toEqual({ kind: "stale-record", name: "mini", sameName: "one" });
		expect(listHosts(db)).toEqual([record("mini")]);
	});

	test("no runner has that name", async () => {
		const { explain } = setup([{ id: "h-other", name: "studio" }]);
		expect(await explain()).toEqual({ kind: "stale-record", name: "mini", sameName: "none" });
	});

	test("two runners share the name", async () => {
		const { explain } = setup([
			{ id: "h-a", name: "mini" },
			{ id: "h-b", name: "mini" },
		]);
		expect(await explain()).toEqual({ kind: "stale-record", name: "mini", sameName: "several" });
	});

	test("the record is for another account or organization than the one in use: says which, so the fix looks there", async () => {
		const { explain } = setup([{ id: "h-new", name: "mini" }]);
		const pinned = { account: "work", organizationId: "o1" };
		const stale = { kind: "stale-record", name: "mini", sameName: "one" } as const;
		expect(await explain({ pinned, active: pinned })).toEqual(stale);
		for (const active of [
			{ account: "work", organizationId: "o2" },
			{ account: "home", organizationId: "o1" },
			{},
			undefined,
		]) {
			expect(await explain({ pinned, active })).toEqual({ ...stale, under: pinned });
		}
	});

	test("two local names for one runner: the one that was used is named", async () => {
		const { db, explain } = setup([{ id: "h-new", name: "mini" }]);
		putHost(db, record("build"));
		expect(await explain({ name: "build" })).toEqual({ kind: "stale-record", name: "build", sameName: "none" });
	});
});

describe("explainNoAccess: anything it cannot be sure of stays no-access", () => {
	test("the runner is still listed", async () => {
		const { explain } = setup([{ id: "h-old", name: "renamed" }]);
		expect(await explain()).toEqual(NO_ACCESS);
	});

	test("the runners cannot be listed, or not in time", async () => {
		const { explain } = setup([]);
		expect(await explain({ listRunners: async () => err({ kind: "network" }) })).toEqual(NO_ACCESS);
		expect(await explain({ listRunners: () => new Promise(() => {}), timeoutMs: 5 })).toEqual(NO_ACCESS);
	});

	test("the session is for another API: its runners are not asked for", async () => {
		const { explain, calls } = setup([{ id: "h-new", name: "mini" }], { sessionApiUrl: "https://other.warden.test" });
		expect(await explain()).toEqual(NO_ACCESS);
		expect(calls()).toBe(0);
	});

	test("no local record of that name points to the runner (host add dials before it records)", async () => {
		const { db, explain, calls } = setup([{ id: "h-new", name: "mini" }]);
		expect(await explain({ name: undefined })).toEqual(NO_ACCESS);
		expect(await explain({ name: "new" })).toEqual(NO_ACCESS);
		putHost(db, record("mini", "h-else"));
		expect(await explain()).toEqual(NO_ACCESS);
		expect(calls()).toBe(0);
	});
});
