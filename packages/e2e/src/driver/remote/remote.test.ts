import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canReadA11yEvents } from "../a11y-events";
import { canReadA11y } from "../a11y-read";
import { el, failWith, fakeDriver, snapshotOf } from "../driver.testing";
import type { Driver, DriverCapabilities, Point } from "../driver.types";
import { canActOnElements } from "../element-actions";
import { canLiveTouch, type TouchPointer } from "../live-touch";
import { canAuditNatively } from "../native-audit";
import { canDetectAlerts } from "../observation-cache";
import { canDriveScreenReader } from "../screen-reader";
import { canSelectAll, canSetText } from "../typing";
import { connectRemoteDriver, type RemoteClient } from "./remote-client";
import { type RemoteServer, serveDriver } from "./remote-server";

const dirs: string[] = [];
const servers: RemoteServer[] = [];
const clients: RemoteClient[] = [];

function socketPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "wrd-"));
	dirs.push(dir);
	return join(dir, "d.sock");
}

afterEach(async () => {
	for (const client of clients.splice(0)) await client.close();
	for (const server of servers.splice(0)) await server.stop();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function serve(driver: Driver, opts: Partial<Parameters<typeof serveDriver>[0]> = {}): Promise<RemoteServer> {
	const server = await serveDriver({ driver, socketPath: socketPath(), ...opts });
	servers.push(server);
	return server;
}

async function connect(server: RemoteServer, opts: { requestTimeoutMs?: number } = {}): Promise<RemoteClient> {
	const connected = await connectRemoteDriver({ socketPath: server.socketPath, readyTimeoutMs: 2000, ...opts });
	if (!connected.success) throw new Error(connected.error.message);
	clients.push(connected.data);
	return connected.data;
}

const screen = snapshotOf([el("button", { id: "go", label: "Go" }), el("text", { label: "Hello" })], {
	platform: "android",
});

describe("remote driver", () => {
	test("the ready event names the driver, its capabilities and optional ops", async () => {
		const driver = fakeDriver({ screens: [screen], platform: "android", id: "emulator-5554", selectAll: true });
		const client = await connect(await serve(driver));
		expect(client.ready.platform).toBe("android");
		expect(client.ready.id).toBe("emulator-5554");
		expect(client.ready.optional).toEqual(["selectAll"]);
		const remote = client.driver();
		expect(remote.platform).toBe("android");
		expect(remote.id).toBe("emulator-5554");
		expect(remote.capabilities).toEqual(driver.capabilities);
		expect(canSelectAll(remote)).toBe(true);
		expect(canSetText(remote)).toBe(false);
	});

	test("calls reach the served driver with their arguments; omitted options stay undefined", async () => {
		const driver = fakeDriver({ screens: [screen], platform: "android" });
		const remote = (await connect(await serve(driver))).driver();
		expect(await remote.tap({ x: 10, y: 20 })).toEqual({ success: true, data: undefined });
		expect(await remote.tap({ x: 1, y: 2 }, { count: 2 })).toEqual({ success: true, data: undefined });
		await remote.app.launch("com.example", { relaunch: false });
		expect(driver.callsOf("tap")).toEqual([
			{ method: "tap", point: { x: 10, y: 20 } },
			{ method: "tap", point: { x: 1, y: 2 }, opts: { count: 2 } },
		]);
		expect(driver.callsOf("app.launch")).toEqual([
			{ method: "app.launch", bundleId: "com.example", opts: { relaunch: false } },
		]);
	});

	test("clock goes over the wire with its options and returns the state", async () => {
		const driver = fakeDriver({ screens: [screen], platform: "android", wallNow: () => 5_000 });
		const remote = (await connect(await serve(driver))).driver();
		const result = await remote.clock({ kind: "offset", ms: 1_000 }, { relaunch: true });
		expect(result).toMatchObject({ success: true, data: { offsetMs: 1_000, nowMs: 6_000 } });
		expect(driver.callsOf("clock")).toEqual([{ method: "clock", op: { kind: "offset", ms: 1_000 } }]);
	});

	test("a snapshot comes back with flat holding the tree's own nodes in preorder", async () => {
		const remote = (await connect(await serve(fakeDriver({ screens: [screen], platform: "android" })))).driver();
		const taken = await remote.snapshot({ interactiveOnly: true });
		if (!taken.success) throw new Error(taken.error.message);
		expect(taken.data.flat.map((e) => e.id)).toEqual(screen.flat.map((e) => e.id));
		expect(taken.data.flat[0]).toBe(taken.data.elements[0]);
	});

	test("a reply far larger than one socket write arrives whole", async () => {
		const many = Array.from({ length: 3000 }, (_, i) =>
			el("text", { id: `row-${i}`, label: `Row number ${i} ${"x".repeat(40)}` })
		);
		const big = snapshotOf(many, { platform: "android" });
		const remote = (await connect(await serve(fakeDriver({ screens: [big], platform: "android" })))).driver();
		const taken = await remote.snapshot();
		if (!taken.success) throw new Error(taken.error.message);
		expect(taken.data.flat).toHaveLength(big.flat.length);
	});

	test("a driver failure is returned, not thrown", async () => {
		const driver = fakeDriver({
			screens: [screen],
			onCall: (call) => (call.method === "tap" ? failWith("E_NO_ELEMENT", "nothing there") : undefined),
		});
		const remote = (await connect(await serve(driver))).driver();
		const tapped = await remote.tap({ x: 0, y: 0 });
		expect(tapped.success).toBe(false);
		if (!tapped.success) expect(tapped.error.code).toBe("E_NO_ELEMENT");
	});

	test("camera goes over the wire (feeds, null, E_CAMERA_DEVICE) as it does for the in-process driver", async () => {
		const driver = fakeDriver({
			screens: [screen],
			platform: "android",
			onCall: (call) =>
				// `null` crosses the wire as an omitted argument: the served driver sees `undefined`, which means the same
				call.method === "camera" && call.op == null ? failWith("E_CAMERA_DEVICE", "claim with --camera") : undefined,
		});
		const remote = (await connect(await serve(driver))).driver();
		const feeds = { back: { kind: "image", path: "/c/back-1.png" } } as const;
		expect(await remote.camera(feeds)).toEqual({ success: true, data: { feeds } });
		const refused = await remote.camera(null);
		expect(!refused.success && refused.error.code).toBe("E_CAMERA_DEVICE");
		expect(driver.callsOf("camera")[0]).toMatchObject({ method: "camera", op: feeds });
	});

	test("capabilities follow the served driver after each op", async () => {
		const base = fakeDriver({ screens: [screen], platform: "android" });
		let caps: DriverCapabilities = { ...base.capabilities, nativeSettle: false };
		const driver: Driver = {
			...base,
			get capabilities() {
				return caps;
			},
			snapshot: async (opts) => {
				caps = { ...caps, nativeSettle: true };
				return base.snapshot(opts);
			},
		};
		const remote = (await connect(await serve(driver))).driver();
		expect(remote.capabilities.nativeSettle).toBe(false);
		await remote.snapshot();
		expect(remote.capabilities.nativeSettle).toBe(true);
	});

	test("a screenshot's bytes survive the trip", async () => {
		const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
		const driver = fakeDriver({
			screens: [screen],
			onCall: (call) => (call.method === "screenshot" ? { data: { png } } : undefined),
		});
		const remote = (await connect(await serve(driver))).driver();
		const shot = await remote.screenshot();
		if (!shot.success) throw new Error(shot.error.message);
		expect(shot.data.png).toEqual(png);
	});

	test("ops from two clients run one at a time", async () => {
		const order: string[] = [];
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const base = fakeDriver({ screens: [screen] });
		const driver: Driver = {
			...base,
			tap: async (point) => {
				order.push(`start ${point.x}`);
				if (point.x === 1) await gate;
				order.push(`end ${point.x}`);
				return { success: true, data: undefined };
			},
		};
		const server = await serve(driver);
		const a = (await connect(server)).driver();
		const b = (await connect(server)).driver();
		const first = a.tap({ x: 1, y: 0 });
		await Bun.sleep(20);
		const second = b.tap({ x: 2, y: 0 });
		await Bun.sleep(20);
		expect(order).toEqual(["start 1"]);
		release();
		await Promise.all([first, second]);
		expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"]);
	});

	test("closing the client only disconnects; stopping the server closes the driver", async () => {
		const driver = fakeDriver({ screens: [screen] });
		const server = await serve(driver);
		const client = await connect(server);
		await client.driver().close();
		expect(driver.closed).toBe(false);
		await server.stop();
		servers.splice(0);
		expect(driver.closed).toBe(true);
	});

	test("a request in flight when the server goes away fails E_HELPER_CRASHED", async () => {
		const base = fakeDriver({ screens: [screen] });
		const driver: Driver = { ...base, tap: () => new Promise(() => undefined) };
		const server = await serve(driver, { closeDriver: false, stopWaitMs: 10 });
		const remote = (await connect(server)).driver();
		const pending = remote.tap({ x: 0, y: 0 });
		await Bun.sleep(20);
		server.drop();
		const tapped = await pending;
		expect(tapped.success).toBe(false);
		if (!tapped.success) expect(tapped.error.code).toBe("E_HELPER_CRASHED");
	});

	test("a request that takes longer than the client's timeout fails E_TIMEOUT", async () => {
		const base = fakeDriver({ screens: [screen] });
		const driver: Driver = { ...base, health: () => new Promise(() => undefined) };
		const remote = (
			await connect(await serve(driver, { closeDriver: false, stopWaitMs: 10 }), { requestTimeoutMs: 50 })
		).driver();
		const health = await remote.health();
		expect(health.success).toBe(false);
		if (!health.success) expect(health.error.code).toBe("E_TIMEOUT");
	});

	test("shutdown is acknowledged and handed to the host", async () => {
		const asked: string[] = [];
		const server = await serve(fakeDriver({ screens: [screen] }), { onShutdown: () => asked.push("shutdown") });
		const client = await connect(server);
		expect((await client.request("shutdown")).success).toBe(true);
		expect(asked).toEqual(["shutdown"]);
	});

	test("an unknown op is E_BAD_REQUEST", async () => {
		const client = await connect(await serve(fakeDriver({ screens: [screen] })));
		const answer = await client.request("explode");
		expect(answer.success).toBe(false);
		if (!answer.success) expect(answer.error.code).toBe("E_BAD_REQUEST");
	});

	test("the server reports idle once no client has been connected for idleMs", async () => {
		const idle: number[] = [];
		const server = await serve(fakeDriver({ screens: [screen] }), { idleMs: 60, onIdle: () => idle.push(1) });
		const client = await connect(server);
		await Bun.sleep(100);
		expect(idle).toEqual([]);
		await client.close();
		clients.splice(0);
		await Bun.sleep(120);
		expect(idle).toEqual([1]);
	});

	test("an android driver's alertIn is answered locally from the snapshot", async () => {
		const driver = fakeDriver({ screens: [screen], platform: "android" });
		const served: Driver = Object.assign(driver, { alertIn: () => null });
		const remote = (await connect(await serve(served, { alertIn: "android" }))).driver();
		expect(canDetectAlerts(remote)).toBe(true);
		if (canDetectAlerts(remote)) expect(remote.alertIn(screen)).toBeNull();
	});

	test("a plain driver offers none of the a11y capabilities", async () => {
		const remote = (await connect(await serve(fakeDriver({ screens: [screen], platform: "android" })))).driver();
		expect(canReadA11y(remote)).toBe(false);
		expect(canReadA11yEvents(remote)).toBe(false);
		expect(canAuditNatively(remote)).toBe(false);
		expect(canDriveScreenReader(remote)).toBe(false);
	});

	test("readA11y sends a snapshot over and gets the merged one back with flat rebuilt", async () => {
		const driver = fakeDriver({
			screens: [screen],
			platform: "android",
			readA11y: (shot) => {
				const first = shot.flat[0];
				if (first) first.a11y = { hint: "opens go" };
				return shot;
			},
		});
		const remote = (await connect(await serve(driver))).driver();
		if (!canReadA11y(remote)) throw new Error("readA11y not offered");
		const read = await remote.readA11y(screen);
		if (!read.success) throw new Error(read.error.message);
		expect(read.data.flat[0]?.a11y?.hint).toBe("opens go");
		expect(read.data.flat[0]).toBe(read.data.elements[0]);
	});

	test("a11yEvents carries the cursor both ways", async () => {
		const seen: (number | undefined)[] = [];
		const driver = fakeDriver({
			screens: [screen],
			platform: "android",
			a11yEvents: (since) => {
				seen.push(since);
				return { events: [{ kind: "announcement", text: "Saved", at: 5, source: "uiad" }], cursor: (since ?? 0) + 1 };
			},
		});
		const remote = (await connect(await serve(driver))).driver();
		if (!canReadA11yEvents(remote)) throw new Error("a11yEvents not offered");
		const first = await remote.a11yEvents();
		const second = await remote.a11yEvents(1);
		expect(first).toMatchObject({ success: true, data: { cursor: 1, events: [{ text: "Saved" }] } });
		expect(second).toMatchObject({ success: true, data: { cursor: 2 } });
		expect(seen).toEqual([undefined, 1]);
	});

	test("auditNatively answers a plain result, not a DriverResult", async () => {
		const driver = fakeDriver({
			screens: [screen],
			platform: "android",
			auditNatively: (options) => ({
				issues: [{ rule: "native", severity: "error", source: "atf", message: `contrast ${options?.contrast}` }],
			}),
		});
		const remote = (await connect(await serve(driver))).driver();
		if (!canAuditNatively(remote)) throw new Error("auditNatively not offered");
		const audit = await remote.auditNatively({ contrast: false });
		expect(audit.issues).toEqual([{ rule: "native", severity: "error", source: "atf", message: "contrast false" }]);
		expect(driver.callsOf("auditNatively")).toEqual([{ method: "auditNatively", options: { contrast: false } }]);
	});

	test("the screen reader calls cross the wire; an absent node stays undefined", async () => {
		const driver = fakeDriver({
			screens: [screen],
			platform: "android",
			screenReader: {
				next: () => screen.flat[0],
				spoken: (since) => ({ lines: [{ text: "Go, button", at: 1, source: "talkback" }], cursor: (since ?? 0) + 1 }),
			},
		});
		const remote = (await connect(await serve(driver))).driver();
		if (!canDriveScreenReader(remote)) throw new Error("screen reader not offered");
		expect(await remote.screenReaderState()).toEqual({ success: true, data: { mode: "real", engine: "talkback" } });
		const next = await remote.screenReaderNext();
		expect(next).toMatchObject({ success: true, data: { identifier: "go" } });
		const prev = await remote.screenReaderPrev();
		expect(prev).toEqual({ success: true, data: undefined });
		expect(await remote.screenReaderActivate()).toEqual({ success: true, data: undefined });
		expect(await remote.screenReaderSpoken(2)).toMatchObject({
			success: true,
			data: { cursor: 3, lines: [{ text: "Go, button" }] },
		});
	});

	test("element actions (TalkBack press / scroll) cross the wire with the element", async () => {
		const driver = fakeDriver({ screens: [screen], platform: "android", elementActions: { handled: true } });
		const remote = (await connect(await serve(driver))).driver();
		if (!canActOnElements(remote)) throw new Error("element actions not offered");
		const target = screen.flat[0];
		if (!target) throw new Error("fixture has no element");
		expect(await remote.pressElement(target)).toEqual({ success: true, data: true });
		expect(await remote.scrollElement("down")).toEqual({ success: true, data: true });
		const pressed = driver.callsOf("pressElement")[0];
		expect(pressed).toMatchObject({ method: "pressElement", element: { identifier: target.identifier } });
		expect(driver.callsOf("scrollElement")).toEqual([{ method: "scrollElement", direction: "down" }]);
	});

	test("a driver without element actions offers none", async () => {
		const remote = (await connect(await serve(fakeDriver({ screens: [screen], platform: "android" })))).driver();
		expect(canActOnElements(remote)).toBe(false);
	});
});

describe("stream ops (STRM-2)", () => {
	function streamService(log: string[]) {
		return {
			start: async (params: Record<string, unknown>) => {
				log.push(`start ${JSON.stringify(params)}`);
				return { success: true as const, data: { path: "/tmp/s.sock", width: 540, height: 1212 } };
			},
			keyframe: async () => {
				log.push("keyframe");
				return { success: true as const, data: {} };
			},
			stats: async () => ({ success: true as const, data: { encoded: 3 } }),
			stop: async () => {
				log.push("stop");
				return { success: true as const, data: { stopped: true } };
			},
		};
	}

	test("a host with a stream service says so and answers stream.start/keyframe/stats/stop with the params sent", async () => {
		const log: string[] = [];
		const driver = fakeDriver({ screens: [screen], platform: "android" });
		const client = await connect(await serve(driver, { stream: streamService(log) }));
		expect(client.ready.stream).toBe(true);
		expect(await client.request("stream.start", { fps: 30, maxEdge: 960 })).toEqual({
			success: true,
			data: { path: "/tmp/s.sock", width: 540, height: 1212 },
		});
		expect((await client.request("stream.keyframe")).success).toBe(true);
		expect(await client.request("stream.stats")).toEqual({ success: true, data: { encoded: 3 } });
		expect(await client.request("stream.stop")).toEqual({ success: true, data: { stopped: true } });
		expect(log).toEqual(['start {"fps":30,"maxEdge":960}', "keyframe", "stop"]);
	});

	test("without one, stream ops are E_UNSUPPORTED and the ready event says nothing", async () => {
		const client = await connect(await serve(fakeDriver({ screens: [screen], platform: "android" })));
		expect(client.ready.stream).toBeUndefined();
		const answer = await client.request("stream.start", {});
		expect(answer.success ? "" : answer.error.code).toBe("E_UNSUPPORTED");
	});

	test("stopping the host stops its stream", async () => {
		const log: string[] = [];
		const server = await serveDriver({
			driver: fakeDriver({ screens: [screen], platform: "android" }),
			socketPath: socketPath(),
			stream: streamService(log),
		});
		await server.stop();
		expect(log).toEqual(["stop"]);
	});

	test("stream ops do not queue behind a slow driver op", async () => {
		const log: string[] = [];
		const driver = fakeDriver({ screens: [screen], platform: "android" });
		const slow: Driver = {
			...driver,
			tap: async () => {
				await Bun.sleep(300);
				return { success: true, data: undefined };
			},
		};
		const client = await connect(await serve(slow, { stream: streamService(log) }));
		const tap = client.driver().tap({ x: 1, y: 1 });
		const started = Date.now();
		await client.request("stream.keyframe");
		expect(Date.now() - started).toBeLessThan(200);
		await tap;
	});
});

describe("live touch over the wire", () => {
	test("offered when the served driver has it; each call reaches it with its point and pointer", async () => {
		const calls: unknown[][] = [];
		const done = async (...args: unknown[]) => {
			calls.push(args);
			return { success: true as const, data: undefined };
		};
		const served = Object.assign(fakeDriver({ screens: [screen], platform: "android" }), {
			touchDown: (point: Point, pointer?: TouchPointer) => done("down", point, pointer),
			touchMove: (point: Point, pointer?: TouchPointer) => done("move", point, pointer),
			touchUp: (point?: Point, pointer?: TouchPointer) => done("up", point, pointer),
			touchCancel: () => done("cancel"),
		});
		const remote = (await connect(await serve(served))).driver();
		if (!canLiveTouch(remote)) throw new Error("no live touch");
		await remote.touchDown({ x: 1, y: 2 }, 1);
		await remote.touchMove({ x: 3, y: 4 });
		await remote.touchUp(undefined, 1);
		await remote.touchCancel();
		expect(calls).toEqual([
			["down", { x: 1, y: 2 }, 1],
			["move", { x: 3, y: 4 }, undefined],
			["up", undefined, 1],
			["cancel"],
		]);
	});

	test("not offered when the served driver lacks it", async () => {
		const remote = (await connect(await serve(fakeDriver({ screens: [screen], platform: "android" })))).driver();
		expect(canLiveTouch(remote)).toBe(false);
	});
});

describe("serveDriver socket permissions", () => {
	test("under the warden home the socket is 0600 in a directory made 0700", async () => {
		const home = dirname(socketPath());
		const run = join(home, "run");
		mkdirSync(run);
		chmodSync(run, 0o755);
		await serve(fakeDriver({ screens: [], platform: "android" }), {
			socketPath: join(run, "d.sock"),
			socketScope: { env: { WARDEN_HOME: home } },
		});
		expect(statSync(run).mode & 0o777).toBe(0o700);
		expect(statSync(join(run, "d.sock")).mode & 0o777).toBe(0o600);
	});
});
