import { describe, expect, test } from "bun:test";
import { childEnv, listLeases, parseLeases } from "./leases";
import { fakeExec, NOW } from "./testing";

const device = { kind: "device", platform: "ios", id: "UDID-1", name: "warden-iphone-17-1" };
const agent = { kind: "agent", sessionId: "s1", cwd: "/w/app" };
const raw = (over: object = {}) => ({
	id: "l_1",
	resource: device,
	owner: agent,
	acquiredAt: NOW,
	heartbeatAt: NOW,
	ttlMs: 300_000,
	state: "alive",
	...over,
});
const parse = (...leases: object[]) => parseLeases(JSON.stringify({ leases }), (pid) => pid === 42);

describe("parseLeases", () => {
	test("a device lease, ending at its last heartbeat plus its ttl", () => {
		expect(parse(raw({ label: "checkout" }))).toEqual({
			success: true,
			data: [
				{
					leaseId: "l_1",
					platform: "ios",
					deviceId: "UDID-1",
					name: "warden-iphone-17-1",
					label: "checkout",
					physical: false,
					owner: { kind: "session", sessionId: "s1" },
					expiry: { kind: "at", at: NOW + 300_000 },
				},
			],
		});
	});

	const expiry = (over: object) => {
		const parsed = parse(raw(over));
		return parsed.success ? parsed.data[0]?.expiry : undefined;
	};

	test("a living process holds its lease: a command that keeps it alive, or the terminal it was claimed in", () => {
		expect(expiry({ pid: 42, heartbeatMs: 30_000 })).toEqual({ kind: "held", by: "command" });
		expect(expiry({ pid: 42 })).toEqual({ kind: "held", by: "terminal" });
	});

	test("once that process is gone the lease runs out: by its ttl, or after three missed beats", () => {
		expect(expiry({ pid: 43 })).toEqual({ kind: "at", at: NOW + 300_000 });
		expect(expiry({ pid: 43, heartbeatMs: 30_000 })).toEqual({ kind: "at", at: NOW + 90_000 });
	});

	test("a device on another Mac names it and ends no later than the host does", () => {
		const resource = { ...device, kind: "host-device", host: "mini", remoteLeaseId: "r", expiresAt: NOW + 1000 };
		expect(parse(raw({ resource }))).toMatchObject({
			data: [{ host: "mini", expiry: { kind: "at", at: NOW + 1000 } }],
		});
	});

	test("a warden cloud device is on warden cloud, not on this Mac", () => {
		const resource = { ...device, kind: "remote-device", id: "dev_1", name: "iPhone 17", account: "me" };
		expect(parse(raw({ resource }))).toMatchObject({ data: [{ deviceId: "dev_1", host: "warden cloud" }] });
	});

	test("owners without a session keep only their folder", () => {
		const user = { kind: "user", pid: 7, cwd: "/w/app" };
		const ci = { kind: "ci", runId: "9" };
		expect(parse(raw({ owner: user }), raw({ owner: ci }))).toMatchObject({
			data: [{ owner: { kind: "folder", cwd: "/w/app" } }, { owner: { kind: "other" } }],
		});
	});

	test("stale leases and other resources are left out, whatever shape they have", () => {
		const others = [{ kind: "port", port: 8091 }, { kind: "build", key: "k" }, { kind: "something-new" }];
		expect(parse(raw({ state: "stale" }), ...others.map((resource) => raw({ resource })))).toEqual({
			success: true,
			data: [],
		});
	});

	test("output that is not a lease list is an error, not an empty list", () => {
		expect(parseLeases("Killed: 9", () => false).success).toBe(false);
		expect(parseLeases(`{"ok":false}`, () => false).success).toBe(false);
		expect(parse(raw({ heartbeatAt: "soon" })).success).toBe(false);
	});
});

describe("listLeases", () => {
	const warden = { argv: ["/bin/warden"], version: "1" };

	test("a failure carries what warden printed", async () => {
		const exec = fakeExec({ "ls --json": { code: 1, stderr: "store is locked\n" } });
		expect(await listLeases({ exec, env: {}, pidAlive: () => false }, warden)).toEqual({
			success: false,
			error: "store is locked",
		});
	});

	test("the child sees no owner identity and sends no telemetry", () => {
		const env = {
			HOME: "/h",
			WARDEN_SESSION_ID: "a",
			CLAUDE_CODE_SESSION_ID: "b",
			CODEX_THREAD_ID: "c",
			WARDEN_HOME: "/stray",
		};
		expect(childEnv(env)).toEqual({ HOME: "/h", WARDEN_TELEMETRY_DISABLED: "1" });
		expect(childEnv(env, "/custom").WARDEN_HOME).toBe("/custom");
	});
});
