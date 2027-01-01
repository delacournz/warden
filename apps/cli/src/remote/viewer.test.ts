import { afterEach, describe, expect, test } from "bun:test";
import type { Lease } from "@delacour/warden-core/types";
import { type TestContext, testContext } from "../testing";
import { CLOSE_GRACE_MS } from "../viewer/launch";
import { fakeViewer } from "../viewer/launch.testing";
import { fakeServer } from "./api.testing";
import { DETACHED_TTL_S, openViewer, pickRemoteLease, REFRESH_MS } from "./viewer";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

/** A context on a fake warden-api with one ready hosted device `rd1` and its lease; `sleepFor` observes the waits. */
function setup(sleepFor: (ms: number) => Promise<void> = async () => undefined) {
	const server = fakeServer();
	server.devices.set("rd1", {
		id: "rd1",
		platform: "ios",
		status: "ready",
		deviceModel: "iphone-17",
		idleTimeoutS: 300,
		startedAt: "2026-10-28T00:00:00.000Z",
	});
	const viewer = fakeViewer();
	ctx = testContext([], { fetch: server.fetch, sleep: sleepFor, spawn: viewer.spawn });
	ctx.env = { ...ctx.env, WARDEN_API_URL: "https://api.test", WARDEN_TOKEN: server.token };
	const lease = ctx.db.insertLease(
		{
			resource: { kind: "remote-device", platform: "ios", id: "rd1", name: "iphone-17" },
			owner: { kind: "agent", sessionId: "s1", cwd: "/" },
			ttlMs: 60_000,
		},
		ctx.now()
	);
	return { ctx, server, viewer, lease };
}

const heartbeats = (server: ReturnType<typeof fakeServer>) =>
	server.calls.filter((c) => c.path === "/v1/devices/rd1/heartbeat").length;

describe("openViewer", () => {
	test("a viewer that cannot be started is an error, not a crash", async () => {
		const { ctx: c, lease } = setup();
		c.spawn = () => {
			throw new Error("ENOENT: posix_spawn '/gone'");
		};
		expect(await openViewer(c, { binary: "/gone", lease, scope: "drive", detach: false })).toEqual({
			success: false,
			error: "the viewer could not open: ENOENT: posix_spawn '/gone'",
		});
	});

	test("first stdin line is the session; the token is on stdin only, never argv or env", async () => {
		const { ctx: c, server, viewer, lease } = setup(() => new Promise(() => undefined));
		const opened = openViewer(c, { binary: "/bin/viewer", lease, scope: "drive", detach: false });
		await Bun.sleep(5);
		viewer.exit(0);
		await opened;
		expect(viewer.stdin[0]).toEqual({
			apiUrl: "https://api.test",
			deviceId: "rd1",
			token: "wvt_1",
			expiresAt: "2026-10-29T00:10:00.000Z",
			scope: "drive",
			title: "iphone-17 · warden",
			platform: "ios",
			detached: false,
			billingUrl: "https://app.warden.test/billing",
		});
		const [spawned] = viewer.spawns;
		expect(spawned?.cmd).toEqual(["/bin/viewer"]);
		const secrets = ["wvt_1", server.token];
		const surface = JSON.stringify([spawned?.cmd, spawned?.env]);
		for (const secret of secrets) expect(surface).not.toContain(secret);
		expect(server.viewerTokens).toEqual([{ deviceId: "rd1", scope: "drive", token: "wvt_1" }]);
	});

	test("billingUrl is left out when billing can't be read or isn't https", async () => {
		for (const billingUrl of ["http://app.warden.test/billing", "javascript:alert(1)"]) {
			const { ctx: c, server, viewer, lease } = setup(() => new Promise(() => undefined));
			server.billing = { ...server.billing, billingUrl };
			const opened = openViewer(c, { binary: "v", lease, scope: "view", detach: true });
			await opened;
			expect(viewer.stdin[0]).not.toHaveProperty("billingUrl");
			c.cleanup();
		}
		ctx = undefined;
	});

	test("each tick writes a refresh line, heartbeats the device and renews the local lease", async () => {
		let ticks = 0;
		const waits: number[] = [];
		const {
			ctx: c,
			server,
			viewer,
			lease,
		} = setup(async (ms) => {
			waits.push(ms);
			if (ms === REFRESH_MS && ++ticks === 3) viewer.exit(0);
			else await Bun.sleep(1);
		});
		const before = lease.heartbeatAt;
		c.now = () => before + 90_000;
		const result = await openViewer(c, { binary: "v", lease, scope: "drive", detach: false });
		expect(result).toEqual({ success: true, data: expect.objectContaining({ exitCode: 0, detached: false }) });
		expect(viewer.stdin.slice(1)).toEqual([
			{ token: "wvt_2", expiresAt: expect.any(String) },
			{ token: "wvt_3", expiresAt: expect.any(String) },
		]);
		expect(heartbeats(server)).toBe(2);
		expect(c.db.getLease(lease.id)?.heartbeatAt).toBe(before + 90_000);
		expect(waits.every((ms) => ms === REFRESH_MS)).toBe(true);
	});

	test("the command resolves with the viewer's exit code and the events it printed", async () => {
		const { ctx: c, viewer, lease } = setup(() => new Promise(() => undefined));
		const opened = openViewer(c, { binary: "v", lease, scope: "view", detach: false });
		await Bun.sleep(5);
		viewer.say({ event: "ready" });
		viewer.say({ event: "streaming" });
		viewer.say({ event: "error", message: "ice failed" });
		viewer.exit(1);
		const result = await opened;
		expect(result).toEqual({
			success: true,
			data: {
				exitCode: 1,
				pid: 4242,
				detached: false,
				release: false,
				events: [{ event: "ready" }, { event: "streaming" }, { event: "error", message: "ice failed" }],
			},
		});
	});

	test("a close event with release: true asks the caller to end the lease", async () => {
		const { ctx: c, viewer, lease } = setup(() => new Promise(() => undefined));
		const opened = openViewer(c, { binary: "v", lease, scope: "drive", detach: false });
		await Bun.sleep(5);
		viewer.say({ event: "close", release: true });
		viewer.exit(0);
		const result = await opened;
		expect(result.success && result.data.release).toBe(true);
		expect(result.success && result.data.events).toEqual([{ event: "close", release: true }]);
	});

	test("a close event with release: false keeps the lease", async () => {
		const { ctx: c, viewer, lease } = setup(() => new Promise(() => undefined));
		const opened = openViewer(c, { binary: "v", lease, scope: "drive", detach: false });
		await Bun.sleep(5);
		viewer.say({ event: "close", release: false });
		viewer.exit(0);
		const result = await opened;
		expect(result.success && result.data.release).toBe(false);
	});

	test("--watch mints a view-scope token", async () => {
		const { ctx: c, server, viewer, lease } = setup(() => new Promise(() => undefined));
		const opened = openViewer(c, { binary: "v", lease, scope: "view", detach: false });
		await Bun.sleep(5);
		viewer.exit(0);
		await opened;
		expect(server.viewerTokens[0]?.scope).toBe("view");
		expect(viewer.stdin[0]?.scope).toBe("view");
	});

	test("--detach: one 1800 s token, stdin closed, released, no timers", async () => {
		const { ctx: c, server, viewer, lease } = setup();
		const result = await openViewer(c, { binary: "v", lease, scope: "drive", detach: true });
		expect(result).toEqual({
			success: true,
			data: { exitCode: 0, events: [], pid: 4242, detached: true, release: false },
		});
		expect(server.viewerTokens).toEqual([{ deviceId: "rd1", scope: "drive", ttlS: DETACHED_TTL_S, token: "wvt_1" }]);
		expect(viewer.stdin).toHaveLength(1);
		expect(viewer.stdin[0]?.detached).toBe(true);
		expect(viewer.stdinClosed()).toBe(true);
		expect(viewer.released()).toBe(true);
		expect(viewer.spawns[0]?.detached).toBe(true);
	});

	test("an abort closes stdin, then kills a viewer that ignores it after the grace period", async () => {
		const graces: number[] = [];
		const {
			ctx: c,
			viewer,
			lease,
		} = setup(async (ms) => {
			if (ms === CLOSE_GRACE_MS) graces.push(ms);
			else await new Promise(() => undefined);
		});
		const abort = new AbortController();
		const opened = openViewer(c, { binary: "v", lease, scope: "drive", detach: false, signal: abort.signal });
		await Bun.sleep(5);
		abort.abort();
		const result = await opened;
		expect(viewer.stdinClosed()).toBe(true);
		expect(graces).toEqual([CLOSE_GRACE_MS]);
		expect(viewer.killed()).toBe(true);
		expect(result.success && result.data.exitCode).toBe(137);
	});

	test("a viewer that exits on EOF is not killed", async () => {
		const {
			ctx: c,
			viewer,
			lease,
		} = setup(async (ms) => {
			if (ms === CLOSE_GRACE_MS) await new Promise(() => undefined);
			else await new Promise(() => undefined);
		});
		const abort = new AbortController();
		const opened = openViewer(c, { binary: "v", lease, scope: "drive", detach: false, signal: abort.signal });
		await Bun.sleep(5);
		abort.abort();
		viewer.exit(0);
		await opened;
		expect(viewer.killed()).toBe(false);
	});

	test("a failing token mint is an error and nothing is spawned", async () => {
		const { ctx: c, server, viewer, lease } = setup();
		const device = server.devices.get("rd1");
		if (device) device.status = "stopped";
		const result = await openViewer(c, { binary: "v", lease, scope: "drive", detach: false });
		expect(result.success).toBe(false);
		expect(viewer.spawns).toEqual([]);
	});

	test("not logged in is reported", async () => {
		const { ctx: c, viewer, lease } = setup();
		c.env = { WARDEN_HOME: c.env.WARDEN_HOME };
		const result = await openViewer(c, { binary: "v", lease, scope: "drive", detach: false });
		expect(!result.success && result.error).toContain("not logged in");
		expect(viewer.spawns).toEqual([]);
	});
});

describe("pickRemoteLease", () => {
	const add = (c: TestContext, id: string, session = "me"): Lease =>
		c.db.insertLease(
			{
				resource: { kind: "remote-device", platform: "ios", id, name: "iphone-17" },
				owner: { kind: "agent", sessionId: session, cwd: "/" },
				ttlMs: 60_000,
			},
			c.now()
		);
	const as = (c: TestContext) => {
		c.env = { ...c.env, WARDEN_SESSION_ID: "me", CLAUDE_CODE_SESSION_ID: "me" };
	};

	test("none → points at claim --remote", () => {
		ctx = testContext([]);
		const r = pickRemoteLease(ctx, undefined);
		expect(!r.success && r.error).toContain("warden claim ios --remote");
	});

	test("an explicit lease id or remote id resolves, a plain device lease does not", () => {
		ctx = testContext([]);
		const lease = add(ctx, "rd9", "other");
		ctx.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "U1", name: "sim" },
				owner: { kind: "agent", sessionId: "me", cwd: "/" },
				ttlMs: 60_000,
			},
			ctx.now()
		);
		const byLease = pickRemoteLease(ctx, lease.id);
		expect(byLease.success && byLease.data.id).toBe(lease.id);
		const byRemote = pickRemoteLease(ctx, "rd9");
		expect(byRemote.success && byRemote.data.id).toBe(lease.id);
		const device = ctx.db.listLeases().find((l) => l.resource.kind === "device");
		const bad = pickRemoteLease(ctx, device?.id);
		expect(!bad.success && bad.error).toContain("not a remote device");
		const unknown = pickRemoteLease(ctx, "nope");
		expect(!unknown.success && unknown.error).toContain("no remote device lease for nope");
	});

	test("one of mine resolves; several are listed", () => {
		ctx = testContext([]);
		as(ctx);
		const mine = add(ctx, "rd1");
		add(ctx, "rd8", "other");
		const one = pickRemoteLease(ctx, undefined);
		expect(one.success && one.data.id).toBe(mine.id);
		add(ctx, "rd2");
		const many = pickRemoteLease(ctx, undefined);
		expect(!many.success && many.error).toContain("2 remote device leases");
		expect(!many.success && many.error).toContain(mine.id);
	});
});
