import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { privateTmpDir } from "@delacour/warden-core/private-fs";
import type { Owner } from "@delacour/warden-core/types";
import { driverError } from "@delacour/warden-e2e/driver/errors";
import { type TestContext, testContext } from "../testing";
import { createEmbedSessions, type EmbedDeps } from "./sessions";
import { deltaUnit, fakeDevice, keyUnit, leaseFor, ME, OTHER } from "./sessions.testing";
import type { EmbedSessions, FrameBatch, OpenRequest } from "./types";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function context(overrides: Parameters<typeof testContext>[1] = {}): TestContext {
	const ctx = testContext([], overrides);
	ctx.env.WARDEN_SESSION_ID = "me";
	cleanups.push(ctx.cleanup);
	return ctx;
}

function sessionsOf(ctx: TestContext, deps: EmbedDeps): EmbedSessions {
	const sessions = createEmbedSessions(ctx, deps);
	cleanups.push(() => sessions.closeAll());
	return sessions;
}

async function openOk(sessions: EmbedSessions, leaseId: string, extra: Partial<OpenRequest> = {}) {
	const opened = await sessions.open({ leaseId, viewerId: "v", owner: ME, ...extra });
	if (!opened.success) throw new Error(`${opened.error.code} ${opened.error.message}`);
	return opened.data;
}

async function openCode(sessions: EmbedSessions, leaseId: string, owner: Owner | undefined = ME) {
	const opened = await sessions.open({ leaseId, viewerId: "v", owner });
	return opened.success ? "ok" : opened.error.code;
}

async function frames(sessions: EmbedSessions, sessionId: string, since = 0, waitMs = 500): Promise<FrameBatch> {
	const batch = await sessions.frames({ sessionId, since, waitMs, batchMs: 0, maxBytes: 100_000 });
	if (!batch.success) throw new Error(batch.error.code);
	return batch.data;
}

/** The first batch that is not `live`. */
async function ending(sessions: EmbedSessions, sessionId: string): Promise<FrameBatch> {
	for (let i = 0; i < 100; i++) {
		const batch = await frames(sessions, sessionId, 1_000, 20);
		if (batch.state !== "live") return batch;
	}
	throw new Error("still live");
}

describe("embed sessions: which leases open", () => {
	test("another session's lease is NOT_OWNER whatever it holds, and nothing is started", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, device.deps);
		expect(await openCode(sessions, leaseFor(ctx, { owner: OTHER }).id)).toBe("NOT_OWNER");
		expect(await openCode(sessions, leaseFor(ctx, { owner: OTHER, id: "SIM-2", ttlMs: -1 }).id)).toBe("NOT_OWNER");
		expect(device.ops).toEqual([]);
	});

	test("a caller without a session opens nothing and sees nothing, not even with WARDEN_VIEW_LEASE set", async () => {
		const ctx = context();
		const lease = leaseFor(ctx);
		ctx.env.WARDEN_VIEW_LEASE = lease.id;
		const sessions = sessionsOf(ctx, fakeDevice().deps);
		const opened = await sessions.open({ leaseId: lease.id, viewerId: "v", owner: undefined });
		expect(opened.success ? "ok" : opened.error.code).toBe("NOT_OWNER");
		expect(sessions.list(undefined)).toEqual([]);
	});

	describe("borrowing (`force`)", () => {
		const SHELL: Owner = { kind: "user", pid: 4242, cwd: "/repo" };
		const CI: Owner = { kind: "ci", runId: "run-1" };
		const HOST: Owner = { kind: "host", machineId: "m", user: "u" };
		const living = (pid: number) => pid === 4242;
		const openAs = async (sessions: EmbedSessions, leaseId: string, owner: Owner, force?: true) => {
			const opened = await sessions.open({ leaseId, viewerId: "v", owner, ...(force ? { force } : {}) });
			return opened.success
				? { code: "ok", sessionId: opened.data.sessionId, message: "" }
				: { sessionId: "", ...opened.error };
		};

		test("a user shell's lease opens only with it, and the refusal says so", async () => {
			const ctx = context();
			const sessions = sessionsOf(ctx, { ...fakeDevice().deps, pidAlive: living });
			const lease = leaseFor(ctx, { owner: SHELL, pid: 4242 });
			const refused = await openAs(sessions, lease.id, ME);
			expect(refused.code).toBe("NOT_OWNER");
			expect(refused.message).toContain("--force");
			expect((await openAs(sessions, lease.id, ME, true)).code).toBe("ok");
		});

		test("an agent's, a CI's or a host user's lease stays NOT_OWNER, without the hint", async () => {
			const ctx = context();
			const device = fakeDevice();
			const sessions = sessionsOf(ctx, device.deps);
			for (const [id, owner] of [
				["A", OTHER],
				["B", CI],
				["C", HOST],
			] as const) {
				const refused = await openAs(sessions, leaseFor(ctx, { owner, id }).id, ME, true);
				expect(refused.code).toBe("NOT_OWNER");
				expect(refused.message).not.toContain("--force");
			}
			expect(device.ops).toEqual([]);
		});

		test("a caller from another Mac borrows nothing and gets no hint", async () => {
			const ctx = context();
			const sessions = sessionsOf(ctx, { ...fakeDevice().deps, pidAlive: living });
			const refused = await openAs(sessions, leaseFor(ctx, { owner: SHELL, pid: 4242 }).id, HOST, true);
			expect(refused.code).toBe("NOT_OWNER");
			expect(refused.message).not.toContain("--force");
		});

		test("a shell that is gone holds nothing to borrow", async () => {
			const ctx = context();
			const sessions = sessionsOf(ctx, { ...fakeDevice().deps, pidAlive: () => false });
			const refused = await openAs(sessions, leaseFor(ctx, { owner: SHELL, pid: 4242, ttlMs: -1 }).id, ME, true);
			expect(refused.code).toBe("LEASE_GONE");
		});

		test("watching it neither extends nor releases it", async () => {
			let now = 1_000_000;
			const ctx = context({ now: () => now });
			const sessions = sessionsOf(ctx, { ...fakeDevice().deps, pidAlive: living });
			const lease = leaseFor(ctx, { owner: SHELL, pid: 4242 });
			const before = ctx.db.getLease(lease.id)?.heartbeatAt;
			const opened = await openAs(sessions, lease.id, ME, true);
			now += 5_000;
			await frames(sessions, opened.sessionId, 0, 20);
			await sessions.close(opened.sessionId);
			expect(ctx.db.getLease(lease.id)?.heartbeatAt).toBe(before);
		});
	});

	test("a lease that ran out lives on while its pid does", async () => {
		const ctx = context();
		const lease = leaseFor(ctx, { ttlMs: -1, pid: 4242 });
		const living = new Set([4242]);
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, { ...device.deps, pidAlive: (pid) => living.has(pid) });
		expect(sessions.list(ME).map((l) => l.leaseId)).toEqual([lease.id]);
		const { sessionId } = await openOk(sessions, lease.id);
		living.clear();
		expect(await ending(sessions, sessionId)).toEqual({ state: "lease_gone", reason: "expired" });
		expect(sessions.list(ME)).toEqual([]);
		expect(await openCode(sessions, lease.id)).toBe("LEASE_GONE");
	});

	test("unknown is NO_LEASE, expired is LEASE_GONE", async () => {
		const ctx = context();
		const sessions = sessionsOf(ctx, fakeDevice().deps);
		expect(await openCode(sessions, "nope")).toBe("NO_LEASE");
		expect(await openCode(sessions, leaseFor(ctx, { ttlMs: -1 }).id)).toBe("LEASE_GONE");
	});

	test("a phone, a host's device, a hosted device and a port are UNSUPPORTED", async () => {
		const ctx = context();
		const sessions = sessionsOf(ctx, fakeDevice().deps);
		expect(await openCode(sessions, leaseFor(ctx, { id: "00008140-001A2B3C4D5E6F70" }).id)).toBe("UNSUPPORTED");
		const resources = [
			{ kind: "port", port: 8099 },
			{ kind: "host-device", host: "mini", platform: "ios", id: "H1", name: "h", remoteLeaseId: "l_r" },
			{ kind: "remote-device", provider: "p", platform: "ios", id: "R1", name: "r" },
		] as const;
		for (const resource of resources) {
			const lease = ctx.db.insertLease({ resource: resource as never, owner: ME, ttlMs: 60_000 }, ctx.now());
			expect(await openCode(sessions, lease.id)).toBe("UNSUPPORTED");
		}
	});

	test("list has this owner's streamable leases only", () => {
		const ctx = context();
		const mine = leaseFor(ctx);
		leaseFor(ctx, { id: "SIM-2", owner: OTHER });
		leaseFor(ctx, { id: "00008140-001A2B3C4D5E6F70" });
		leaseFor(ctx, { id: "SIM-3", ttlMs: -1 });
		expect(sessionsOf(ctx, fakeDevice().deps).list(ME)).toEqual([
			{ leaseId: mine.id, platform: "ios", udid: "SIM-1", name: "warden-iphone-1" },
		]);
	});

	test("a driver or stream that cannot open is SOURCE (or UNSUPPORTED), and what was open is closed", async () => {
		const ctx = context();
		const lease = leaseFor(ctx);
		const noDriver = fakeDevice();
		noDriver.deps.openDriver = async () => ({ success: false, error: "no helper" });
		expect(await openCode(sessionsOf(ctx, noDriver.deps), lease.id)).toBe("SOURCE");
		const noStart = fakeDevice();
		noStart.service.start = async () => ({ success: false, error: driverError("E_UNSUPPORTED", "old helper") });
		expect(await openCode(sessionsOf(ctx, noStart.deps), lease.id)).toBe("UNSUPPORTED");
		expect(noStart.ops).toContain("close-client");
		const noSocket = fakeDevice();
		noSocket.deps.connectUnits = async () => ({ success: false, error: "refused" });
		expect(await openCode(sessionsOf(ctx, noSocket.deps), lease.id)).toBe("SOURCE");
		expect(noSocket.count("stop")).toBe(1);
	});
});

describe("embed sessions: frames", () => {
	test("the first unit is a key with its codec, whatever came before it, and a keyframe was asked for", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, device.deps);
		const { sessionId, screen } = await openOk(sessions, leaseFor(ctx).id);
		expect(screen.width).toBeGreaterThan(0);
		expect(device.count("keyframe")).toBeGreaterThan(0);
		device.send(deltaUnit(), keyUnit(), deltaUnit());
		const batch = await frames(sessions, sessionId);
		if (batch.state !== "live") throw new Error(batch.state);
		expect(batch.units.map((u) => [u.seq, u.key, u.codec])).toEqual([
			[1, true, "avc1.640028"],
			[2, false, undefined],
		]);
		expect(batch.units[0]?.ptsUs).toBe(10);
	});

	test("a call waits for a unit, and answers empty when waitMs passes without one", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, device.deps);
		const { sessionId } = await openOk(sessions, leaseFor(ctx).id);
		expect(await frames(sessions, sessionId, 0, 20)).toEqual({ state: "live", units: [], dropped: 0 });
		const waiting = frames(sessions, sessionId, 0, 5_000);
		device.send(keyUnit());
		expect(await waiting).toMatchObject({ state: "live", units: [{ seq: 1 }] });
	});

	test("the encoder's settings reach stream.start; an encoder of its own gets a socket of its own", async () => {
		const ctx = context();
		const lease = leaseFor(ctx);
		const shared = fakeDevice("device");
		await openOk(sessionsOf(ctx, shared.deps), lease.id, { fps: 30, maxEdge: 800, bitrate: 200_000 });
		expect(shared.starts).toEqual([{ fps: 30, maxEdge: 800, bitrate: 200_000 }]);
		const own = fakeDevice("own");
		await openOk(sessionsOf(ctx, own.deps), lease.id);
		await openOk(sessionsOf(ctx, own.deps), lease.id);
		const paths = own.starts.map((s) => String(s.path));
		expect(new Set(paths).size).toBe(2);
		// warden's own short directory: a long TMPDIR would not fit a socket path
		expect(paths.every((p) => dirname(p) === privateTmpDir() && p.endsWith(".sock"))).toBe(true);
	});

	test("bytes that lost their framing end the stream as failed", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, device.deps);
		const { sessionId } = await openOk(sessions, leaseFor(ctx).id);
		device.send(new Uint8Array(13).fill(0xff));
		expect(await ending(sessions, sessionId)).toMatchObject({ state: "failed" });
		expect(device.count("stop")).toBe(1);
	});
});

describe("embed sessions: endings", () => {
	test("a released lease is lease_gone, stream.stop runs once and close adds none", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, device.deps);
		const lease = leaseFor(ctx);
		const { sessionId } = await openOk(sessions, lease.id);
		ctx.db.deleteLeases([lease.id], { type: "released", now: ctx.now() });
		expect(await ending(sessions, sessionId)).toEqual({ state: "lease_gone", reason: "released" });
		await sessions.close(sessionId);
		expect(device.count("stop")).toBe(1);
	});

	test("the stream stops on release even when nobody asks for frames", async () => {
		const ctx = context();
		const device = fakeDevice();
		const lease = leaseFor(ctx);
		await openOk(sessionsOf(ctx, device.deps), lease.id);
		ctx.db.deleteLeases([lease.id], { type: "released", now: ctx.now() });
		await Bun.sleep(80);
		expect(device.count("stop")).toBe(1);
	});

	test("a lease that ran out is expired, also when it was already swept", async () => {
		let now = 1_000_000;
		const ctx = context({ now: () => now });
		for (const swept of [false, true]) {
			const lease = leaseFor(ctx, { id: `SIM-${swept}` });
			const sessions = sessionsOf(ctx, fakeDevice().deps);
			const { sessionId } = await openOk(sessions, lease.id);
			now += 120_000;
			if (swept) ctx.db.deleteLeases([lease.id], { type: "expired", now });
			expect(await ending(sessions, sessionId)).toEqual({ state: "lease_gone", reason: "expired" });
		}
	});

	test("frames heartbeats the lease; opening, watching the clock and input do not", async () => {
		let now = 1_000_000;
		const ctx = context({ now: () => now });
		const lease = leaseFor(ctx);
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, device.deps);
		const { sessionId } = await openOk(sessions, lease.id);
		now += 5_000;
		await sessions.input({ sessionId, frame: '{"type":"goHome"}' });
		await Bun.sleep(40);
		expect(ctx.db.getLease(lease.id)?.heartbeatAt).toBe(1_000_000);
		await frames(sessions, sessionId, 0, 1);
		expect(ctx.db.getLease(lease.id)?.heartbeatAt).toBe(now);
	});

	test("nobody asked for frames for idleMs: the stream stops and the session is gone", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, { ...device.deps, idleMs: 30 });
		const { sessionId } = await openOk(sessions, leaseFor(ctx).id);
		await Bun.sleep(120);
		expect(device.count("stop")).toBe(1);
		const batch = await sessions.frames({ sessionId, since: 0, waitMs: 0, batchMs: 0, maxBytes: 1 });
		expect(batch.success ? "ok" : batch.error.code).toBe("NO_SESSION");
	});

	test("a long poll is not idle", async () => {
		const ctx = context();
		const sessions = sessionsOf(ctx, { ...fakeDevice().deps, idleMs: 30 });
		const { sessionId } = await openOk(sessions, leaseFor(ctx).id);
		expect(await frames(sessions, sessionId, 0, 120)).toMatchObject({ state: "live" });
	});

	test("the reader closing while this is still the holder is failed (its helper stopped), not stopped", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, device.deps);
		const { sessionId } = await openOk(sessions, leaseFor(ctx).id);
		device.endReader();
		expect(await ending(sessions, sessionId)).toMatchObject({
			state: "failed",
			message: expect.stringContaining("its helper or encoder stopped"),
		});
		expect(device.count("stop")).toBe(0);
	});

	test("a release that takes the helper down first is lease_gone, not failed", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, { ...device.deps, eofGraceMs: 100 });
		const lease = leaseFor(ctx);
		const { sessionId } = await openOk(sessions, lease.id);
		device.endReader();
		await Bun.sleep(20);
		ctx.db.deleteLeases([lease.id], { type: "released", now: ctx.now() });
		expect(await ending(sessions, sessionId)).toMatchObject({ state: "lease_gone" });
	});

	test("a teardown that hangs does not hold close or the final batch up", async () => {
		const ctx = context();
		const device = fakeDevice();
		device.service.stop = () => new Promise(() => undefined);
		const sessions = sessionsOf(ctx, { ...device.deps, closeWaitMs: 30 });
		const { sessionId } = await openOk(sessions, leaseFor(ctx).id);
		const started = performance.now();
		expect((await sessions.close(sessionId)).success).toBe(true);
		expect(performance.now() - started).toBeLessThan(500);
	});

	test("closeAll waits for a driver that takes longer than the rest: its close puts the device's settings back", async () => {
		const ctx = context();
		const device = fakeDevice();
		let restored = false;
		device.driver.close = async () => {
			await Bun.sleep(100);
			restored = true;
		};
		const sessions = sessionsOf(ctx, { ...device.deps, closeWaitMs: 20 });
		await openOk(sessions, leaseFor(ctx).id);
		await sessions.closeAll();
		expect(restored).toBe(true);
	});

	test("a driver whose close hangs holds the teardown up for driverWaitMs at most", async () => {
		const ctx = context();
		const device = fakeDevice();
		device.driver.close = () => new Promise(() => undefined);
		const sessions = sessionsOf(ctx, { ...device.deps, driverWaitMs: 30 });
		const { sessionId } = await openOk(sessions, leaseFor(ctx).id);
		const started = performance.now();
		expect((await sessions.close(sessionId)).success).toBe(true);
		expect(performance.now() - started).toBeLessThan(500);
	});
});

describe("embed sessions: a hung input", () => {
	test("does not keep the encoder running", async () => {
		const ctx = context();
		const device = fakeDevice();
		device.driver.pressButton = () => new Promise(() => undefined);
		const sessions = sessionsOf(ctx, { ...device.deps, closeWaitMs: 40 });
		const { sessionId } = await openOk(sessions, leaseFor(ctx).id);
		void sessions.input({ sessionId, frame: '{"type":"goHome"}' });
		await sessions.close(sessionId);
		expect(device.count("stop")).toBe(1);
	});
});

describe("embed sessions: the newest viewer wins", () => {
	for (const where of ["the same process", "another process on the same WARDEN_HOME"]) {
		test(`a second open in ${where} supersedes the first, which never stops the shared stream`, async () => {
			const ctx = context();
			const device = fakeDevice("device");
			const lease = leaseFor(ctx);
			const first = sessionsOf(ctx, device.deps);
			const second = where === "the same process" ? first : sessionsOf(ctx, device.deps);
			const a = await openOk(first, lease.id);
			const b = await openOk(second, lease.id);
			expect(await ending(first, a.sessionId)).toEqual({ state: "superseded" });
			await first.close(a.sessionId);
			expect(device.count("stop")).toBe(0);
			device.send(keyUnit());
			expect(await frames(second, b.sessionId)).toMatchObject({ state: "live", units: [{ seq: 1 }] });
			await second.close(b.sessionId);
			expect(device.count("stop")).toBe(1);
		});
	}

	test("a superseded viewer closed before it noticed does not stop the newer stream", async () => {
		const ctx = context();
		const device = fakeDevice("device");
		const lease = leaseFor(ctx);
		const slow = { ...device.deps, tickMs: 60_000 };
		const first = sessionsOf(ctx, slow);
		const a = await openOk(first, lease.id);
		device.readers.length = 0;
		await openOk(sessionsOf(ctx, slow), lease.id);
		await first.close(a.sessionId);
		expect(device.count("stop")).toBe(0);
	});

	test("an encoder of its own is stopped by the superseded viewer, or it would run on", async () => {
		const ctx = context();
		const device = fakeDevice("own");
		const lease = leaseFor(ctx);
		const first = sessionsOf(ctx, device.deps);
		const a = await openOk(first, lease.id);
		await openOk(sessionsOf(ctx, device.deps), lease.id);
		expect(await ending(first, a.sessionId)).toEqual({ state: "superseded" });
		await first.close(a.sessionId);
		expect(device.count("stop")).toBe(1);
	});

	test("the record of a lease that is gone is dropped by the next open", async () => {
		const ctx = context();
		const sessions = sessionsOf(ctx, fakeDevice().deps);
		const old = leaseFor(ctx);
		await openOk(sessions, old.id);
		const record = (id: string) => existsSync(join(String(ctx.env.WARDEN_HOME), "embed", `${id}.json`));
		expect(record(old.id)).toBe(true);
		ctx.db.deleteLeases([old.id], { type: "released", now: ctx.now() });
		const next = leaseFor(ctx, { id: "SIM-2" });
		await openOk(sessions, next.id);
		expect([record(old.id), record(next.id)]).toEqual([false, true]);
	});
});

test("an Android display that is turned gets upright points turned with it, from the first press on", async () => {
	const ctx = context();
	const device = fakeDevice();
	ctx.exec = async (argv) => {
		const asked = argv.join(" ").includes("mCurrentRotation");
		return { exitCode: 0, stdout: asked ? "mCurrentRotation=ROTATION_90" : "", stderr: "" };
	};
	const sessions = sessionsOf(ctx, device.deps);
	const { sessionId, screen } = await openOk(sessions, leaseFor(ctx, { platform: "android", id: "emulator-5554" }).id);
	await sessions.input({ sessionId, frame: JSON.stringify({ type: "touch", phase: "down", x: 100, y: 200 }) });
	expect(device.touches).toEqual([`down ${200 * 3},${(screen.width - 100) * 3}`]);
});

describe("embed sessions: input", () => {
	const down = '{"type":"touch","phase":"down","x":5,"y":6}';

	test("frames reach the device in order; what it cannot take comes back as refused", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, device.deps);
		const { sessionId } = await openOk(sessions, leaseFor(ctx).id);
		const up = '{"type":"touch","phase":"up","x":5,"y":6}';
		const sent = await Promise.all([down, up].map((frame) => sessions.input({ sessionId, frame })));
		expect(sent).toEqual([
			{ success: true, data: { refused: [] } },
			{ success: true, data: { refused: [] } },
		]);
		expect(device.touches).toEqual(["down 5,6", "up"]);
		for (const type of ["screenshot", "conditionsQuery", "nope"]) {
			const refused = await sessions.input({ sessionId, frame: JSON.stringify({ type, id: "a" }) });
			expect(refused).toMatchObject({ success: true, data: { refused: [{ type }] } });
		}
	});

	test("watch refuses input", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, device.deps);
		const { sessionId } = await openOk(sessions, leaseFor(ctx).id, { watch: true });
		expect(await sessions.input({ sessionId, frame: down })).toMatchObject({ data: { refused: [{ type: "touch" }] } });
		expect(device.touches).toEqual([]);
	});

	test("a lease released a moment ago takes no more input, though no tick has seen it", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, { ...device.deps, tickMs: 60_000 });
		const lease = leaseFor(ctx);
		const { sessionId } = await openOk(sessions, lease.id);
		ctx.db.deleteLeases([lease.id], { type: "released", now: ctx.now() });
		const sent = await sessions.input({ sessionId, frame: down });
		expect(sent.success ? "ok" : sent.error.code).toBe("LEASE_GONE");
		expect(device.touches).toEqual([]);
	});

	test("closeAll lifts a held finger, stops each stream, and refuses later opens", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, device.deps);
		const lease = leaseFor(ctx);
		const { sessionId } = await openOk(sessions, lease.id);
		await sessions.input({ sessionId, frame: down });
		await sessions.closeAll();
		expect(device.touches).toEqual(["down 5,6", "cancel"]);
		expect(device.count("stop")).toBe(1);
		expect(await openCode(sessions, lease.id)).toBe("NO_SESSION");
	});

	test("closeAll waits for a session that is already closing", async () => {
		const ctx = context();
		const device = fakeDevice();
		let stopped = false;
		device.service.stop = async () => {
			await Bun.sleep(40);
			stopped = true;
			return { success: true, data: {} };
		};
		const sessions = sessionsOf(ctx, device.deps);
		const { sessionId } = await openOk(sessions, leaseFor(ctx).id);
		void sessions.close(sessionId);
		await sessions.closeAll();
		expect(stopped).toBe(true);
	});

	test("closeAll during an open closes what it opened", async () => {
		const ctx = context();
		const device = fakeDevice();
		const sessions = sessionsOf(ctx, device.deps);
		const opening = openCode(sessions, leaseFor(ctx).id);
		await sessions.closeAll();
		expect(await opening).toBe("NO_SESSION");
		expect(device.count("start")).toBe(device.count("stop"));
		expect(device.count("close-client")).toBeLessThanOrEqual(1);
	});
});

test("a landscape iPhone app's points reach it: they run past the upright screen's width", async () => {
	const ctx = context();
	const device = fakeDevice();
	const sessions = sessionsOf(ctx, device.deps);
	const { sessionId, screen } = await openOk(sessions, leaseFor(ctx).id);
	const x = screen.height - 10;
	expect(x).toBeGreaterThan(screen.width);
	await sessions.input({ sessionId, frame: JSON.stringify({ type: "touch", phase: "down", x, y: 20 }) });
	expect(device.touches).toEqual([`down ${x},20`]);
});
