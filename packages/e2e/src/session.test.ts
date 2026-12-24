import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exec } from "@delacour/warden-core/exec";
import { realNativeLogDeps } from "./devtools/native-log";
import { el, fakeDriver as scriptedDriver, snapshotOf } from "./driver/driver.testing";
import type { Driver, DriverResult } from "./driver/driver.types";
import { canObserve } from "./driver/observation-cache";
import type { E2eEnv } from "./env";
import { E2eError } from "./errors";
import type { AttemptContext } from "./runner/fixtures.types";
import type { TraceEvent, TraceWriter } from "./runner/trace";
import {
	type AttemptBinding,
	attemptSession,
	createSession,
	devtoolsTarget,
	getSession,
	resetSession,
	setDefaultDriverFactory,
	setDefaultHidRecovery,
	setDefaultNativeLog,
} from "./session";

const dirs: string[] = [];
const tmp = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "wdn-session-"));
	dirs.push(dir);
	return dir;
};

afterEach(async () => {
	await resetSession();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const envIn = (out: string): E2eEnv => ({
	udid: "U1",
	platform: "ios",
	bundleId: "com.acme.app",
	launchArgs: [],
	out,
	timeoutMs: 120_000,
	actionTimeoutMs: 30_000,
	assertionTimeoutMs: 5_000,
	logTimestamps: false,
});

/** The smallest Driver the session needs: it only ever calls `close`. */
function fakeDriver(): { driver: Driver; closed: () => number } {
	let closes = 0;
	const driver = {
		platform: "ios",
		id: "U1",
		async close() {
			closes += 1;
		},
	} as unknown as Driver;
	return { driver, closed: () => closes };
}

function factory() {
	const fake = fakeDriver();
	const calls: E2eEnv[] = [];
	const open = async (env: E2eEnv): DriverResult<Driver> => {
		calls.push(env);
		return { success: true, data: fake.driver };
	};
	return { open, calls, fake };
}

describe("Session biometrics", () => {
	const scripted = (platform: "ios" | "android", biometrics: boolean, physical = false) => {
		const fake = scriptedDriver({ platform, screens: [] });
		const session = createSession({
			env: {
				...envIn(tmp()),
				platform,
				...(biometrics ? { biometrics: true } : {}),
				...(physical ? { deviceKind: "physical" as const } : {}),
			},
			driverFactory: async () => ({ success: true, data: fake }),
			exitHook: false,
		});
		return { fake, session };
	};

	test("a biometrics iOS session enrolls when the driver opens", async () => {
		const { fake, session } = scripted("ios", true);
		await session.driver();
		await session.driver();
		expect(fake.callsOf("biometrics")).toEqual([{ method: "biometrics", op: "enroll" }]);
	});

	test("an enroll whose read-back is not enrolled is applied again", async () => {
		const { fake, session } = scripted("ios", true);
		let reads = 0;
		const real = fake.biometrics.bind(fake);
		fake.biometrics = async (op) => {
			const state = await real(op);
			reads += 1;
			return state.success && reads < 2 ? { success: true, data: { ...state.data, enrolled: false } } : state;
		};
		await session.driver();
		expect(reads).toBe(2);
	});

	test("a physical iPhone is never enrolled: its sensor is real", async () => {
		const { fake, session } = scripted("ios", true, true);
		await session.driver();
		expect(fake.callsOf("biometrics")).toEqual([]);
	});

	test("plain iOS and Android sessions do not", async () => {
		for (const [platform, bio] of [
			["ios", false],
			["android", true],
		] as const) {
			const { fake, session } = scripted(platform, bio);
			await session.driver();
			expect(fake.callsOf("biometrics")).toEqual([]);
		}
	});
});

describe("Session keychain acl", () => {
	const scripted = (
		platform: "ios" | "android",
		env: { keychainAcl?: boolean; biometrics?: boolean; physical?: boolean },
		capable = true
	) => {
		const fake = scriptedDriver({ platform, screens: [], keychainAcl: capable });
		const notes: string[] = [];
		const session = createSession({
			env: {
				...envIn(tmp()),
				platform,
				...(env.keychainAcl === undefined ? {} : { keychainAcl: env.keychainAcl }),
				...(env.biometrics ? { biometrics: true } : {}),
				...(env.physical ? { deviceKind: "physical" as const } : {}),
			},
			driverFactory: async () => ({ success: true, data: fake }),
			exitHook: false,
			log: (line) => notes.push(line),
		});
		return { fake, session, notes };
	};

	test("WARDEN_KEYCHAIN_ACL=1 turns the shim on when the driver opens, before any launch", async () => {
		const { fake, session } = scripted("ios", { keychainAcl: true, biometrics: true });
		await session.driver();
		await session.driver();
		expect(fake.callsOf("keychainAcl").map((c) => c.op)).toEqual([{ kind: "on" }]);
		expect(fake.callsOf("app.launch")).toEqual([]);
	});

	test("an explicit 0 turns it off, so a suite never inherits the lease's earlier switch; unset leaves it", async () => {
		const off = scripted("ios", { keychainAcl: false });
		await off.session.driver();
		expect(off.fake.callsOf("keychainAcl").map((c) => c.op)).toEqual([{ kind: "off" }]);
		const unset = scripted("ios", {});
		await unset.session.driver();
		expect(unset.fake.callsOf("keychainAcl")).toEqual([]);
	});

	test("without biometrics it still turns on, with one note that biometry-only items will read as not found", async () => {
		const { fake, session, notes } = scripted("ios", { keychainAcl: true });
		await session.driver();
		expect(fake.callsOf("keychainAcl")).toHaveLength(1);
		expect(notes.filter((n) => n.includes("keychainAcl") && n.includes("biometrics"))).toHaveLength(1);
	});

	test("a physical iPhone and Android are never asked: one note says why", async () => {
		for (const [platform, physical] of [
			["ios", true],
			["android", false],
		] as const) {
			const { fake, session, notes } = scripted(platform, { keychainAcl: true, biometrics: true, physical }, false);
			await session.driver();
			expect(fake.callsOf("keychainAcl")).toEqual([]);
			expect(notes.some((n) => n.includes("a physical device enforces ACLs itself"))).toBe(true);
		}
	});
});

describe("Session", () => {
	test("driver factory is not called until the first driver()", async () => {
		const f = factory();
		const session = createSession({ env: envIn(tmp()), driverFactory: f.open, exitHook: false });
		expect(f.calls).toHaveLength(0);
		await session.driver();
		expect(f.calls).toHaveLength(1);
	});

	test("driver is opened once and shared, even concurrently", async () => {
		const f = factory();
		const env = envIn(tmp());
		const session = createSession({ env, driverFactory: f.open, exitHook: false });
		const [a, b] = await Promise.all([session.driver(), session.driver()]);
		const c = await session.driver();
		expect(a.id).toBe(f.fake.driver.id);
		expect(b).toBe(a);
		expect(c).toBe(a);
		expect(session.peekDriver()).toBe(a);
		expect(f.calls).toEqual([env]);
	});

	test("a failed open throws E2eError DRIVER and can be retried", async () => {
		let attempts = 0;
		const fake = fakeDriver();
		const session = createSession({
			env: envIn(tmp()),
			exitHook: false,
			driverFactory: async () => {
				attempts += 1;
				if (attempts === 1) {
					return { success: false, error: { code: "E_NOT_BOOTED", message: "boot it", retryable: false } };
				}
				return { success: true, data: fake.driver };
			},
		});
		const error = await session.driver().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(E2eError);
		expect(error).toMatchObject({ code: "DRIVER", message: "E_NOT_BOOTED: boot it" });
		expect((await session.driver()).id).toBe(fake.driver.id);
	});

	test("a throwing factory is also a DRIVER error", async () => {
		const session = createSession({
			env: envIn(tmp()),
			exitHook: false,
			driverFactory: async () => {
				throw new Error("spawn failed");
			},
		});
		await expect(session.driver()).rejects.toMatchObject({ code: "DRIVER", message: "spawn failed" });
	});

	test("out is absolute and created; results append under it", async () => {
		const out = join(tmp(), "nested", "out");
		const session = createSession({ env: envIn(out), driverFactory: factory().open, exitHook: false });
		expect(session.out).toBe(out);
		expect(existsSync(out)).toBe(true);
		session.results.append({
			file: "/a.e2e.ts",
			title: ["t"],
			status: "passed",
			durationMs: 1,
			startedAt: 1,
			device: { udid: "U1", platform: "ios" },
		});
		expect(existsSync(join(out, "results.jsonl"))).toBe(true);
	});

	test("close() closes an opened driver once and is idempotent", async () => {
		const f = factory();
		const session = createSession({ env: envIn(tmp()), driverFactory: f.open, exitHook: false });
		await session.driver();
		await Promise.all([session.close(), session.close()]);
		await session.close();
		expect(f.fake.closed()).toBe(1);
		await expect(session.driver()).rejects.toMatchObject({ code: "SESSION" });
	});

	test("close() without ever opening the driver never calls the factory", async () => {
		const f = factory();
		const session = createSession({ env: envIn(tmp()), driverFactory: f.open, exitHook: false });
		await session.close();
		expect(f.calls).toHaveLength(0);
		expect(f.fake.closed()).toBe(0);
	});

	test("registers an exit hook and removes it on close", async () => {
		const before = process.listenerCount("exit");
		const session = createSession({ env: envIn(tmp()), driverFactory: factory().open });
		expect(process.listenerCount("exit")).toBe(before + 1);
		await session.close();
		expect(process.listenerCount("exit")).toBe(before);
	});

	test("without a driver factory the open fails as DRIVER", async () => {
		// another test file in this process may have imported the preload, which installs the real factory
		setDefaultDriverFactory(undefined);
		const session = createSession({ env: envIn(tmp()), exitHook: false });
		await expect(session.driver()).rejects.toMatchObject({ code: "DRIVER" });
	});
});

function recordingAttempt(): { attempt: AttemptContext; events: TraceEvent[]; flushes: () => number } {
	const events: TraceEvent[] = [];
	let flushed = 0;
	const trace: TraceWriter = {
		path: "/dev/null",
		write: (event) => void events.push(event),
		flush: () => {
			flushed += 1;
		},
	};
	const attempt: AttemptContext = {
		signal: new AbortController().signal,
		dir: "/dev/null",
		short: "spec",
		trace,
		depth: 0,
		files: new Set(),
		softFailures: [],
	};
	return { attempt, events, flushes: () => flushed };
}

const spansOf = (events: readonly TraceEvent[]) => events.flatMap((e) => (e.type === "span" ? [e] : []));

describe("Session spans", () => {
	const open = () =>
		createSession({
			env: envIn(tmp()),
			exitHook: false,
			driverFactory: async () => ({
				success: true,
				data: scriptedDriver({ screens: [snapshotOf([el("button", { id: "go" })])] }),
			}),
		});

	test("driver calls inside an attempt are driver.* spans in that attempt's trace", async () => {
		const session = open();
		const first = recordingAttempt();
		const second = recordingAttempt();
		const driver = await session.driver();
		session.enterAttempt(first.attempt);
		await driver.snapshot();
		await driver.tap({ x: 1, y: 1 });
		session.leaveAttempt();
		session.enterAttempt(second.attempt);
		await driver.snapshot();
		expect(spansOf(first.events).map((s) => s.op)).toEqual(["driver.snapshot", "driver.tap"]);
		expect(spansOf(second.events).map((s) => s.op)).toEqual(["driver.snapshot"]);
	});

	test("the driver offers the observation cache: a read it serves from memory writes no snapshot span, an input ends it", async () => {
		const session = open();
		const { attempt, events } = recordingAttempt();
		const driver = await session.driver();
		expect(canObserve(driver)).toBe(true);
		if (!canObserve(driver)) return;
		session.enterAttempt(attempt);
		await driver.observe({ reuse: true });
		await driver.observe({ reuse: true });
		await driver.tap({ x: 1, y: 1 });
		await driver.observe({ reuse: true });
		expect(spansOf(events).map((s) => s.op)).toEqual(["driver.snapshot", "driver.tap", "driver.snapshot"]);
	});

	test("driver calls outside an attempt write nothing and still work", async () => {
		const session = open();
		const driver = await session.driver();
		expect((await driver.snapshot()).success).toBe(true);
	});

	test("peekDriver returns the traced driver too (failure capture goes through it)", async () => {
		const session = open();
		const { attempt, events } = recordingAttempt();
		await session.driver();
		session.enterAttempt(attempt);
		await session.peekDriver()?.snapshot();
		expect(spansOf(events)).toHaveLength(1);
	});

	test("session.span times a call into the running attempt's trace", async () => {
		const session = open();
		const { attempt, events } = recordingAttempt();
		session.enterAttempt(attempt);
		const value = await session.span("device.settle", async () => "done", { detail: () => ({ via: "stream" }) });
		expect(value).toBe("done");
		expect(spansOf(events)[0]).toMatchObject({ op: "device.settle", ok: true, detail: { via: "stream" } });
	});

	test("session.span outside an attempt just runs the call", async () => {
		const session = open();
		expect(await session.span("device.home", async () => 7)).toBe(7);
	});

	test("a span's driver calls nest inside it: both are written, the inner one first", async () => {
		const session = open();
		const { attempt, events } = recordingAttempt();
		const driver = await session.driver();
		session.enterAttempt(attempt);
		await session.span("device.snapshot", async () => driver.snapshot());
		expect(spansOf(events).map((s) => s.op)).toEqual(["driver.snapshot", "device.snapshot"]);
	});
});

describe("attempt slot", () => {
	test("leaveAttempt(ctx) and enterAttempt(next, replacing) never touch another attempt's slot", () => {
		const session = createSession({ env: envIn(tmp()), exitHook: false });
		const old = recordingAttempt().attempt;
		const next = recordingAttempt().attempt;
		session.enterAttempt(next);
		session.enterAttempt({ ...old, depth: 0 }, old);
		session.leaveAttempt(old);
		expect(session.attempt).toBe(next);
		const cleanup = { ...next, depth: 0 };
		session.enterAttempt(cleanup, next);
		expect(session.attempt).toBe(cleanup);
		session.leaveAttempt(cleanup);
		expect(session.attempt).toBeUndefined();
		session.enterAttempt(next);
		session.leaveAttempt();
		expect(session.attempt).toBeUndefined();
	});

	test("attemptSession follows its own binding, not the running attempt", async () => {
		const session = createSession({ env: envIn(tmp()), exitHook: false });
		const own = recordingAttempt();
		const other = recordingAttempt();
		let binding: AttemptBinding = { context: own.attempt, finished: false };
		const bound = attemptSession(session, () => binding);
		session.enterAttempt(other.attempt);
		await bound.step("locator", "tap", async () => undefined);
		await bound.span("device.home", async () => undefined);
		expect(bound.signal).toBe(own.attempt.signal);
		expect(bound.attempt).toBe(own.attempt);
		expect(own.events.map((e) => e.type)).toEqual(["step-start", "step-end", "span"]);
		expect(other.events).toEqual([]);

		binding = {
			context: { ...own.attempt, signal: AbortSignal.abort(new E2eError("SESSION", "attempt finished")) },
			finished: true,
		};
		await expect(bound.step("locator", "tap", async () => undefined)).rejects.toMatchObject({ code: "SESSION" });
		expect(bound.signal.aborted).toBe(true);
		expect(bound.attempt).toBeUndefined();
		expect(bound.trace).toBeUndefined();
		expect(await bound.span("device.home", async () => 1)).toBe(1);
		expect(own.events).toHaveLength(3);
		expect(other.events).toEqual([]);
	});
});

describe("getSession", () => {
	test("is a process-wide singleton on globalThis", async () => {
		const f = factory();
		const first = getSession({ env: envIn(tmp()), driverFactory: f.open, exitHook: false });
		expect(getSession()).toBe(first);
		const holder = globalThis as Record<symbol, unknown>;
		expect(holder[Symbol.for("@delacour/warden-e2e/session")]).toBe(first);
	});

	test("close() forgets the singleton", async () => {
		const first = getSession({ env: envIn(tmp()), driverFactory: factory().open, exitHook: false });
		await first.close();
		const second = getSession({ env: envIn(tmp()), driverFactory: factory().open, exitHook: false });
		expect(second).not.toBe(first);
	});

	test("without env and without WARDEN_UDID it throws SESSION", () => {
		const saved = process.env.WARDEN_UDID;
		delete process.env.WARDEN_UDID;
		try {
			expect(() => getSession()).toThrow(E2eError);
		} finally {
			if (saved !== undefined) process.env.WARDEN_UDID = saved;
		}
	});
});

describe("devtoolsTarget", () => {
	test("pins the inspector page to the leased device when it has a name", () => {
		expect(devtoolsTarget({ ...envIn("/o"), deviceName: "warden-iphone-17-5" })).toEqual({
			appId: "com.acme.app",
			deviceName: "warden-iphone-17-5",
		});
	});

	test("without a device name only the app id picks the page", () => {
		expect(devtoolsTarget(envIn("/o"))).toEqual({ appId: "com.acme.app" });
	});
});

describe("Session native log private data", () => {
	const open = async (opts: { platform?: "ios" | "android"; physical?: boolean; env?: string }) => {
		const calls: string[] = [];
		const platform = opts.platform ?? "ios";
		const fake = scriptedDriver({ platform, screens: [] });
		const previous = process.env.WARDEN_NATIVE_LOG_PRIVATE;
		if (opts.env === undefined) delete process.env.WARDEN_NATIVE_LOG_PRIVATE;
		else process.env.WARDEN_NATIVE_LOG_PRIVATE = opts.env;
		try {
			const session = createSession({
				env: {
					...envIn(tmp()),
					platform,
					...(opts.physical ? { deviceKind: "physical" as const } : {}),
				},
				driverFactory: async () => ({ success: true, data: fake }),
				nativeLog: {
					exec: async (cmd) => {
						calls.push(cmd.join(" "));
						return { exitCode: 0, stdout: "", stderr: "" };
					},
					adb: "adb",
					fs: { listReports: () => [], copy: () => {}, write: () => {} },
					reportsDir: "/r",
				},
				exitHook: false,
			});
			await session.driver();
			await session.driver();
		} finally {
			if (previous === undefined) delete process.env.WARDEN_NATIVE_LOG_PRIVATE;
			else process.env.WARDEN_NATIVE_LOG_PRIVATE = previous;
		}
		return calls;
	};

	test("an iOS simulator gets private_data:on once, when the driver opens", async () => {
		expect(await open({})).toEqual([
			"xcrun simctl spawn U1 log config --status",
			"xcrun simctl spawn U1 log config --mode private_data:on",
		]);
	});

	test("WARDEN_NATIVE_LOG_PRIVATE=0 opts out", async () => {
		expect(await open({ env: "0" })).toEqual([]);
	});

	test("Android and a physical iPhone are left alone", async () => {
		expect(await open({ platform: "android" })).toEqual([]);
		expect(await open({ physical: true })).toEqual([]);
	});
});

describe("a device on a host (WARDEN_HOST_DRIVER)", () => {
	afterEach(() => {
		setDefaultNativeLog(undefined);
		setDefaultHidRecovery(undefined);
	});

	const hostEnv = (platform: E2eEnv["platform"] = "ios"): E2eEnv => ({
		...envIn(tmp()),
		platform,
		host: "studio",
		hostDriver: ["ssh", "studio", "__driver-serve"],
	});

	/** An `exec` that records every argv, wired the way `preload.ts` wires the real one: as the session defaults. */
	function recordingDefaults(): string[][] {
		const calls: string[][] = [];
		const exec: Exec = async (argv) => {
			calls.push([...argv]);
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		setDefaultNativeLog(realNativeLogDeps(exec, "adb"));
		setDefaultHidRecovery({ exec });
		return calls;
	}

	test("makes no local device call, wires neither native log nor HID recovery, and says so once", async () => {
		const calls = recordingDefaults();
		const lines: string[] = [];
		const session = createSession({
			env: hostEnv(),
			driverFactory: factory().open,
			log: (line) => lines.push(line),
			exitHook: false,
		});

		await session.driver();
		await session.resetDevice();
		await session.driver();

		expect(calls).toEqual([]);
		expect(session.nativeLog).toBeUndefined();
		expect(session.recoverHid).toBeUndefined();
		expect(lines).toEqual([
			"native log: not collected for a device on a host (studio): a failure has no native.log or crash reports",
		]);
		await session.close();
	});

	test("seams passed to the session are ignored too, on Android as well", () => {
		const exec: Exec = async () => ({ exitCode: 0, stdout: "", stderr: "" });
		for (const platform of ["ios", "android"] as const) {
			const session = createSession({
				env: hostEnv(platform),
				nativeLog: realNativeLogDeps(exec, "adb"),
				hidRecovery: { exec },
				exitHook: false,
			});
			expect(session.nativeLog).toBeUndefined();
			expect(session.recoverHid).toBeUndefined();
		}
	});

	test("a local device keeps private data on, native log and HID recovery, with no note", async () => {
		const calls = recordingDefaults();
		const lines: string[] = [];
		const session = createSession({
			env: envIn(tmp()),
			driverFactory: factory().open,
			log: (line) => lines.push(line),
			exitHook: false,
		});

		await session.driver();

		expect(calls.map((argv) => argv.join(" "))).toEqual([
			"xcrun simctl spawn U1 log config --status",
			"xcrun simctl spawn U1 log config --mode private_data:on",
		]);
		expect(session.nativeLog).toBeDefined();
		expect(session.recoverHid).toBeDefined();
		expect(lines).toEqual([]);
		await session.close();
	});
});
