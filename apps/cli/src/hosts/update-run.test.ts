import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "@delacour/warden-core/store";
import type { Owner } from "@delacour/warden-core/types";
import { type TestContext, testContext } from "../testing";
import { saveEnrollment, writeCredential } from "./enroll-store";
import { savePolicy } from "./policy";
import { NO_RECORD, saveUpdateRecord, updatesOffHere } from "./update-record";
import { describeUpdates, hostAutoUpdate, macInUse, timedFetch, uplinkPreflight } from "./update-run";
import { hostToken } from "./uplink-run";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

function ctx(enrolled = true): TestContext {
	const c = testContext([]);
	ctxs.push(c);
	if (!enrolled) return c;
	writeCredential(c.env, "whc_secret");
	const pin = { hostId: "h1", organizationId: "o1", apiUrl: "https://api.example", relayUrl: "wss://relay.example" };
	saveEnrollment(c, { ...pin, enrolledAt: 1 });
	return c;
}

const member: Owner = { kind: "host", machineId: "m", user: "u", org: "o1" };
const overSsh: Owner = { kind: "host", machineId: "m", user: "u" };

describe("macInUse", () => {
	const lease = (owner: Owner, heartbeatAt: number) => ({
		listLeases: () => [
			{
				id: "l1",
				resource: { kind: "device" as const, platform: "ios" as const, id: "U", name: "iPhone" },
				owner,
				acquiredAt: 0,
				heartbeatAt,
				ttlMs: 90_000,
			},
		],
		listQueue: () => [],
	});

	const gone = () => false;

	test("a lapsed lease still counts while its process lives, and a queued claim until its process is gone", () => {
		const lapsed = lease(member, 0)
			.listLeases()
			.map((l) => ({ ...l, pid: 7 }));
		const held = { listLeases: () => lapsed, listQueue: () => [] };
		expect(macInUse(held, "members", 500_000, (pid) => pid === 7)).toBe(true);
		expect(macInUse(held, "members", 500_000, gone)).toBe(false);
		const queued = (pid?: number) => ({
			listLeases: () => [],
			listQueue: () => [
				{
					id: "q1",
					platform: "ios" as const,
					profile: "p",
					units: 1,
					priority: 0,
					enqueuedAt: 1,
					heartbeatAt: 1,
					owner: member,
					...(pid === undefined ? {} : { pid }),
				},
			],
		});
		expect(macInUse(queued(7), "anyone", 2_000, (pid) => pid === 7)).toBe(true);
		expect(macInUse(queued(7), "anyone", 2_000, gone)).toBe(false);
		expect(macInUse(queued(), "anyone", 2_000, gone)).toBe(true);
		expect(macInUse(queued(7), "members", 2_000, (pid) => pid === 7)).toBe(false);
	});

	test("a member's held device counts for both; a lapsed one for neither", () => {
		expect(macInUse(lease(member, 1_000), "members", 2_000, gone)).toBe(true);
		expect(macInUse(lease(member, 1_000), "anyone", 2_000, gone)).toBe(true);
		expect(macInUse(lease(member, 1_000), "anyone", 500_000, gone)).toBe(false);
	});

	test("an ssh laptop or the Mac's own user counts as someone, not as a member", () => {
		expect(macInUse(lease(overSsh, 1_000), "members", 2_000, gone)).toBe(false);
		expect(macInUse(lease(overSsh, 1_000), "anyone", 2_000, gone)).toBe(true);
	});

	test("a golden simulator being built holds off even an update that was asked for; another build does not", () => {
		const building = (key: string) => ({
			listLeases: () =>
				lease(overSsh, 1_000)
					.listLeases()
					.map((l) => ({ ...l, resource: { kind: "build" as const, key } })),
			listQueue: () => [],
		});
		expect(macInUse(building("golden:ios"), "members", 2_000, gone)).toBe(true);
		expect(macInUse(building("app:x"), "members", 2_000, gone)).toBe(false);
	});
});

describe("uplinkPreflight", () => {
	const storeVersion = (c: TestContext) =>
		c.db.db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;

	test("an enrolled Mac passes", () => {
		expect(uplinkPreflight(ctx(), hostToken)).toBe(0);
	});

	test("a store this version cannot migrate fails, on a copy: the running version's own is left as it was", () => {
		const c = ctx();
		// the tables of the newest schema are there already, so migrating from 1 fails
		c.db.db.exec("PRAGMA user_version = 1");
		expect(uplinkPreflight(c, hostToken)).toBe(1);
		expect(c.stderr.join("\n")).toContain("preflight");
		expect(storeVersion(c)).toBe(1);
	});

	test("leaves no copy of the store behind", () => {
		const left = () => readdirSync(tmpdir()).filter((name) => name.startsWith("warden-preflight-"));
		const before = left();
		uplinkPreflight(ctx(), hostToken);
		expect(left()).toEqual(before);
	});

	test("not enrolled, or no credential: exit 1, and the credential is never printed", () => {
		expect(uplinkPreflight(ctx(false), hostToken)).toBe(1);
		const c = ctx();
		writeCredential(c.env, "");
		expect(uplinkPreflight(c, hostToken)).toBe(1);
		expect(c.stderr.join("\n")).not.toContain("whc_");
	});

	test("no store at all is a failure, and none is made", async () => {
		const c = ctx();
		const env = { ...c.env, WARDEN_HOME: join(c.cwd, "elsewhere") };
		expect(uplinkPreflight({ ...c, env }, hostToken)).toBe(1);
		expect(await Bun.file(join(env.WARDEN_HOME, "warden.db")).exists()).toBe(false);
	});
});

describe("warden host auto-update", () => {
	test("off sticks, on clears it, status only reads", () => {
		const c = ctx();
		expect(hostAutoUpdate(c, "off", {})).toBe(0);
		expect(updatesOffHere(c.db)).toBe(true);
		expect(hostAutoUpdate(c, "status", { json: true })).toBe(0);
		expect(JSON.parse(c.stdout.at(-1) ?? "{}")).toMatchObject({ here: "off", state: "off-on-host" });
		expect(hostAutoUpdate(c, "on", {})).toBe(0);
		expect(updatesOffHere(c.db)).toBe(false);
	});

	test("off hides an older failure's reason: it is not why nothing happens now", () => {
		const c = ctx();
		saveUpdateRecord(c.db, { ...NO_RECORD, state: "failed", reason: "rolled-back", latest: "1.1.0" });
		hostAutoUpdate(c, "off", { json: true });
		expect(JSON.parse(c.stdout.at(-1) ?? "{}")).toMatchObject({ state: "off-on-host", reason: null });
	});

	test("on after an off says where updates stand now, before the service has looked again", () => {
		const status = (latest: string | null, bad: string | null = null) => {
			const c = ctx();
			saveUpdateRecord(c.db, { ...NO_RECORD, state: "off-on-host", latest, bad, checkedAt: 1 });
			expect(hostAutoUpdate(c, "on", { json: true })).toBe(0);
			expect(hostAutoUpdate(c, "status", {})).toBe(0);
			return { doc: JSON.parse(c.stdout[0] ?? "{}"), text: c.stdout.at(-1) };
		};
		const ready = status("99.0.0");
		expect(ready.doc).toMatchObject({ here: "on", state: "waiting", latest: "99.0.0", reason: null });
		expect(ready.text).toContain("99.0.0 is ready");
		expect(status("0.0.1").doc).toMatchObject({ state: "current" });
		expect(status("99.0.0", "99.0.0").doc).toMatchObject({ state: "failed", reason: "rolled-back" });
	});

	test("shows the web app's setting", () => {
		const c = ctx();
		const limits = { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false };
		savePolicy(c.db, { t: "policy", ...limits, autoUpdate: false });
		hostAutoUpdate(c, "status", { json: true });
		expect(JSON.parse(c.stdout.at(-1) ?? "{}")).toMatchObject({ here: "on", webApp: false });
	});

	test("another word, or a Mac that is not a runner: exit 1", () => {
		expect(hostAutoUpdate(ctx(), "maybe", {})).toBe(1);
		expect(hostAutoUpdate(ctx(false), "off", {})).toBe(1);
	});
});

test("a registry that stalls, before or during its answer, is given up on", async () => {
	const stalled = new ReadableStream({ start: (body) => body.enqueue(new Uint8Array([123])) });
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (req) => (req.url.endsWith("/body") ? new Response(stalled) : new Promise<Response>(() => {})),
	});
	try {
		const url = `http://127.0.0.1:${server.port}`;
		await expect(timedFetch(50)(`${url}/headers`)).rejects.toThrow();
		const answer = await timedFetch(200)(`${url}/body`);
		await expect(answer.text()).rejects.toThrow();
	} finally {
		await server.stop(true);
	}
});

test("the record survives a reopened store", () => {
	const c = ctx();
	const record = { ...NO_RECORD, latest: "1.1.0", asked: true, pending: { from: "1.0.0", to: "1.1.0", starts: 2 } };
	saveUpdateRecord(c.db, record);
	const again = openStore(join(c.cwd, "warden.db"));
	expect(JSON.parse(again.getMeta("host_update") ?? "{}")).toEqual(record);
	again.close();
});

test("describeUpdates: a waiting version is not promised while the web app has updates off", () => {
	const waiting = { ...NO_RECORD, state: "waiting" as const, latest: "1.1.0" };
	expect(describeUpdates(waiting, { offHere: false, policy: true })).toContain("installs when nobody uses");
	expect(describeUpdates(waiting, { offHere: false, policy: false })).toContain("off in the web app");
});
