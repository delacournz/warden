import { afterEach, describe, expect, test } from "bun:test";
import type { Owner, Platform } from "@delacour/warden-core/types";
import { err, ok } from "@delacour/warden-types/result";
import { type TestContext, testContext } from "../testing";
import type { HostLease } from "./claim";
import { awaitHostDevices, HOST_READY_BUDGET_MS, type HostReadyDeps, hostWarmAllowed, type ReadyProbe } from "./ready";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const OWNER: Owner = { kind: "agent", sessionId: "s1", cwd: "/repo" };
const TIMEOUT = "E_TIMEOUT: The simulator's accessibility service did not answer within the query's 10.0s timeout";

/** A context whose clock only moves when the wait sleeps. */
function rig(): {
	ctx: TestContext;
	clock: { t: number };
	slept: number[];
	sleep: NonNullable<HostReadyDeps["sleep"]>;
} {
	const clock = { t: 1_000_000 };
	const slept: number[] = [];
	const ctx = testContext([], { now: () => clock.t });
	ctxs.push(ctx);
	const sleep: NonNullable<HostReadyDeps["sleep"]> = async (ms) => {
		slept.push(ms);
		clock.t += ms;
	};
	return { ctx, clock, slept, sleep };
}

function lease(ctx: TestContext, n: number, platform: Platform = "ios"): HostLease {
	const resource = {
		kind: "host-device" as const,
		host: "mac",
		remoteLeaseId: `R${n}`,
		platform,
		id: `UDID-${n}`,
		name: `warden-iphone-${n}`,
	};
	const made = ctx.db.insertLease({ resource, owner: OWNER, ttlMs: 5 * 60_000 }, ctx.now());
	return { ...made, resource };
}

/** A connect whose probes answer each snapshot from `answers` in turn (the last one repeats). */
function scripted(answers: readonly (string | undefined)[], log: string[] = []) {
	let asked = 0;
	const connect: NonNullable<HostReadyDeps["connect"]> = async (_ctx, l) => {
		log.push(`connect ${l.resource.id}`);
		const probe: ReadyProbe = {
			snapshot: async () => {
				const answer = answers[Math.min(asked++, answers.length - 1)];
				log.push(answer === undefined ? `answered ${l.resource.id}` : `silent ${l.resource.id}`);
				return answer === undefined ? ok(undefined) : err(answer);
			},
			close: async () => {
				log.push(`close ${l.resource.id}`);
			},
		};
		return ok(probe);
	};
	return connect;
}

describe("hostWarmAllowed", () => {
	test("on unless WARDEN_HOST_WARM is 0", () => {
		expect(hostWarmAllowed({})).toBe(true);
		expect(hostWarmAllowed({ WARDEN_HOST_WARM: "1" })).toBe(true);
		expect(hostWarmAllowed({ WARDEN_HOST_WARM: "0" })).toBe(false);
	});
});

describe("awaitHostDevices", () => {
	test("a device that answers its first read is ready at once, with nothing said", async () => {
		const { ctx, sleep, slept } = rig();
		const log: string[] = [];
		const lines: string[] = [];
		const l = lease(ctx, 1);
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{ onWait: (line) => lines.push(line) },
			{ connect: scripted([undefined], log), sleep, beat: async () => {} }
		);
		expect(waited.get(l.id)).toEqual({ kind: "ready", ms: 0, tries: 1 });
		expect(log).toEqual(["connect UDID-1", "answered UDID-1", "close UDID-1"]);
		expect(slept).toEqual([]);
		expect(lines).toEqual([]);
	});

	test("reads that time out are retried after 2 s, then every 5 s, until one answers", async () => {
		const { ctx, sleep, slept } = rig();
		const log: string[] = [];
		const lines: string[] = [];
		const l = lease(ctx, 1);
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{ onWait: (line) => lines.push(line) },
			{ connect: scripted([TIMEOUT, TIMEOUT, undefined], log), sleep, beat: async () => {} }
		);
		expect(waited.get(l.id)).toEqual({ kind: "ready", ms: 7000, tries: 3 });
		expect(slept).toEqual([2000, 5000]);
		expect(log.filter((line) => line.startsWith("connect"))).toHaveLength(3);
		expect(log.filter((line) => line.startsWith("close"))).toHaveLength(3);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("warden-iphone-1");
		expect(lines[0]).toContain("not answering yet");
		expect(lines[0]).toContain("E_TIMEOUT");
		expect(lines[1]).toBe("warden-iphone-1: ready after 7 s");
	});

	test("a driver that cannot be opened five times in a row is given up on at once, not after the whole budget", async () => {
		const { ctx, sleep, slept } = rig();
		const lines: string[] = [];
		const l = lease(ctx, 1);
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{ onWait: (line) => lines.push(line) },
			{ connect: async () => err("mac: no lease R1"), sleep, beat: async () => {} }
		);
		expect(waited.get(l.id)).toEqual({ kind: "not-ready", ms: 17_000, tries: 5, error: "mac: no lease R1" });
		expect(slept).toEqual([2000, 5000, 5000, 5000]);
		expect(lines.at(-1)).toContain("its driver on the host cannot be reached");
		expect(lines.at(-1)).toContain("mac: no lease R1");
	});

	test("a driver that is slow to fail is waited for like a silent device: the host may still be starting it", async () => {
		const { ctx, sleep, clock } = rig();
		const lines: string[] = [];
		const l = lease(ctx, 1);
		let connects = 0;
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{ onWait: (line) => lines.push(line) },
			{
				// seven connections that each give up after 30 s (the helper is not up yet), then one that answers
				connect: async () => {
					if (++connects > 7) return ok({ snapshot: async () => ok(undefined), close: async () => {} });
					clock.t += 30_000;
					return err("mac: the driver was not ready within 30 s");
				},
				sleep,
				beat: async () => {},
				budgetMs: 600_000,
			}
		);
		expect(waited.get(l.id)?.kind).toBe("ready");
		expect(connects).toBe(8);
		expect(lines.join("\n")).not.toContain("cannot be reached");
	});

	test("a read the device did not answer starts that count again", async () => {
		const { ctx, sleep } = rig();
		const l = lease(ctx, 1);
		// four failed connects, one silent read, four failed connects, then an answer
		const script = ["x", "x", "x", "x", TIMEOUT, "x", "x", "x", "x", undefined];
		let at = 0;
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{},
			{
				connect: async () => {
					const step = script[at++];
					if (step === "x") return err("mac: ssh: connection refused");
					return ok({ snapshot: async () => (step === undefined ? ok(undefined) : err(step)), close: async () => {} });
				},
				sleep,
				beat: async () => {},
			}
		);
		expect(waited.get(l.id)?.kind).toBe("ready");
		expect(at).toBe(10);
	});

	test("an interrupt while the driver is still being opened ends the wait at once", async () => {
		const { ctx, sleep } = rig();
		const controller = new AbortController();
		const l = lease(ctx, 1);
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{ signal: controller.signal },
			{
				// an ssh connection that never comes up
				connect: () => {
					queueMicrotask(() => controller.abort());
					return new Promise<never>(() => {});
				},
				sleep,
				beat: async () => {},
			}
		);
		expect(waited.get(l.id)).toEqual({ kind: "interrupted" });
	});

	test("a driver that cannot be reached is a failed try like any other", async () => {
		const { ctx, sleep } = rig();
		let connects = 0;
		const l = lease(ctx, 1);
		const answering = scripted([undefined]);
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{},
			{
				connect: async (c, hostLease) =>
					++connects === 1 ? err("mac: ssh: connection refused") : answering(c, hostLease),
				sleep,
				beat: async () => {},
			}
		);
		expect(waited.get(l.id)).toEqual({ kind: "ready", ms: 2000, tries: 2 });
	});

	test("a device still silent when the budget is spent is handed back not ready, with a warning", async () => {
		const { ctx, sleep } = rig();
		const lines: string[] = [];
		const log: string[] = [];
		const l = lease(ctx, 1);
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{ onWait: (line) => lines.push(line) },
			{ connect: scripted([TIMEOUT], log), sleep, beat: async () => {}, budgetMs: 20_000 }
		);
		const got = waited.get(l.id);
		expect(got?.kind).toBe("not-ready");
		if (got?.kind !== "not-ready") throw new Error("expected not-ready");
		expect(got.error).toContain("E_TIMEOUT");
		expect(got.ms).toBeLessThanOrEqual(20_000);
		expect(lines.at(-1)).toContain("still not answering");
		expect(lines.at(-1)).toContain("the first app launch on it may not stay up");
		expect(log.filter((line) => line.startsWith("connect")).length).toBe(
			log.filter((line) => line.startsWith("close")).length
		);
	});

	test("the default budget is long enough for a slow hosted runner", () => {
		expect(HOST_READY_BUDGET_MS).toBeGreaterThanOrEqual(180_000);
	});

	test("an interrupted run stops waiting and tries nothing more", async () => {
		const { ctx, clock } = rig();
		const controller = new AbortController();
		const log: string[] = [];
		const l = lease(ctx, 1);
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{ signal: controller.signal },
			{
				connect: scripted([TIMEOUT], log),
				sleep: async (ms) => {
					clock.t += ms;
					controller.abort();
				},
				beat: async () => {},
			}
		);
		expect(waited.get(l.id)).toEqual({ kind: "interrupted" });
		expect(log.filter((line) => line.startsWith("connect"))).toHaveLength(1);
	});

	test("an interrupt during a read ends the wait at once and closes that connection", async () => {
		const { ctx, sleep } = rig();
		const controller = new AbortController();
		const log: string[] = [];
		const l = lease(ctx, 1);
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{ signal: controller.signal },
			{
				connect: async () =>
					ok({
						// a read the device never answers
						snapshot: () => {
							queueMicrotask(() => controller.abort());
							return new Promise<never>(() => {});
						},
						close: async () => {
							log.push("close");
						},
					}),
				sleep,
				beat: async () => {},
			}
		);
		expect(waited.get(l.id)).toEqual({ kind: "interrupted" });
		expect(log).toEqual(["close"]);
	});

	test("a read that took long is followed by a renewal before the wait returns", async () => {
		const { ctx, sleep, clock } = rig();
		const beats: number[] = [];
		const l = lease(ctx, 1);
		const started = clock.t;
		let reads = 0;
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{},
			{
				// each read takes 40 s; the second one answers
				connect: async () =>
					ok({
						snapshot: async () => {
							clock.t += 40_000;
							return ++reads < 2 ? err(TIMEOUT) : ok(undefined);
						},
						close: async () => {},
					}),
				sleep,
				beat: async () => {
					beats.push(clock.t - started);
				},
			}
		);
		expect(waited.get(l.id)).toEqual({ kind: "ready", ms: 82_000, tries: 2 });
		// after the first read and its 2 s pause, then once more as the wait ends: the caller's keepalive starts later
		expect(beats).toEqual([42_000, 82_000]);
	});

	test("a long wait renews the host's lease every 30 s and the local lease when it ends", async () => {
		const { ctx, sleep, clock } = rig();
		const beats: string[][] = [];
		const l = lease(ctx, 1);
		const started = clock.t;
		const answers = [...Array.from({ length: 14 }, () => TIMEOUT), undefined];
		const waited = await awaitHostDevices(
			ctx,
			[l],
			{},
			{
				connect: scripted(answers),
				sleep,
				beat: async (_ctx, leases) => {
					beats.push(leases.map((x) => x.resource.remoteLeaseId));
				},
			}
		);
		expect(waited.get(l.id)?.kind).toBe("ready");
		// 2 s + 13 × 5 s = 67 s of waiting: beats at ≥30 s and ≥60 s
		expect(beats).toEqual([["R1"], ["R1"]]);
		expect(ctx.db.getLease(l.id)?.heartbeatAt).toBe(started + 67_000);
	});

	test("only iOS devices are waited for", async () => {
		const { ctx, sleep } = rig();
		const log: string[] = [];
		const android = lease(ctx, 1, "android");
		const waited = await awaitHostDevices(
			ctx,
			[android],
			{},
			{ connect: scripted([undefined], log), sleep, beat: async () => {} }
		);
		expect(waited.size).toBe(0);
		expect(log).toEqual([]);
	});

	test("several devices are waited for side by side", async () => {
		const { ctx, sleep } = rig();
		const log: string[] = [];
		const a = lease(ctx, 1);
		const b = lease(ctx, 2);
		const waited = await awaitHostDevices(
			ctx,
			[a, b],
			{},
			{ connect: scripted([undefined], log), sleep, beat: async () => {} }
		);
		expect([...waited.values()].map((w) => w.kind)).toEqual(["ready", "ready"]);
		expect(log.slice(0, 2)).toEqual(["connect UDID-1", "connect UDID-2"]);
	});
});
