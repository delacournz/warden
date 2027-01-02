import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { markLeaseEnding } from "@delacour/warden-core/lease-ending";
import type { Owner } from "@delacour/warden-core/types";
import { el, fakeDriver, snapshotOf } from "@delacour/warden-e2e/driver/driver.testing";
import type { Driver, DriverResult } from "@delacour/warden-e2e/driver/driver.types";
import { driverError } from "@delacour/warden-e2e/driver/errors";
import type { LiveTouch } from "@delacour/warden-e2e/driver/live-touch";
import type { StreamService } from "@delacour/warden-e2e/driver/remote/remote-server";
import { ok } from "@delacour/warden-types/result";
import type { PublisherProcess } from "../stream/relay";
import { joinViewers, MAX_VIEWERS, viewersDir } from "../stream/viewers";
import { type TestContext, testContext } from "../testing";
import { createDeviceStreamCommand, type DeviceStreamDeps } from "./device-stream";
import { LEASE_CHECK_MS } from "./driver-serve";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const ME = { kind: "agent", sessionId: "me", cwd: "/" } as const;
const OTHER = { kind: "agent", sessionId: "other", cwd: "/" } as const;
const SECRET = '[{"urls":"turn:t.example:3478","username":"u","credential":"hunter2"}]';
const enc = new TextEncoder();
const dec = new TextDecoder();

function context(argv: string[] = []): TestContext {
	const ctx = testContext(argv);
	ctx.env.WARDEN_SESSION_ID = "me";
	ctxs.push(ctx);
	return ctx;
}

function leaseFor(ctx: TestContext, opts: { platform?: "ios" | "android"; id?: string; owner?: Owner } = {}) {
	return ctx.db.insertLease(
		{
			resource: { kind: "device", platform: opts.platform ?? "ios", id: opts.id ?? "SIM-1", name: "warden-iphone-1" },
			owner: opts.owner ?? ME,
			ttlMs: 60_000,
		},
		ctx.now()
	);
}

function pipe() {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const stream = new ReadableStream<Uint8Array>({
		start: (c) => {
			controller = c;
		},
	});
	return { stream, push: (t: string) => controller.enqueue(enc.encode(t)), end: () => controller.close() };
}

type Spawned = { argv: readonly string[]; env: Record<string, string>; stdin: string[] };

/** Everything the command reaches, faked; the publisher prints `script` and exits 0 when its stdin ends. */
function wire(script: string[] = []) {
	const stdin = pipe();
	const stdout: string[] = [];
	const ops: string[] = [];
	const spawned: Spawned[] = [];
	const touches: string[] = [];
	let kill: (code: number) => void = () => undefined;
	const driver: Driver & LiveTouch = Object.assign(
		fakeDriver({
			screens: [snapshotOf([el("button", { id: "go" })], { platform: "ios" })],
			platform: "ios",
			id: "SIM-1",
		}),
		{
			touchDown: (p: { x: number; y: number }): DriverResult<void> => {
				touches.push(`down ${p.x},${p.y}`);
				return Promise.resolve(ok(undefined));
			},
			touchMove: (): DriverResult<void> => Promise.resolve(ok(undefined)),
			touchUp: (p?: { x: number; y: number }): DriverResult<void> => {
				touches.push(`up ${p?.x},${p?.y}`);
				return Promise.resolve(ok(undefined));
			},
			touchCancel: (): DriverResult<void> => Promise.resolve(ok(undefined)),
		}
	);
	const service: StreamService = {
		start: (params) => {
			ops.push(`start ${JSON.stringify(params)}`);
			return Promise.resolve(ok({ path: "/tmp/au.sock", width: 390, height: 844 }));
		},
		keyframe: () => {
			ops.push("keyframe");
			return Promise.resolve(ok({}));
		},
		stats: () => Promise.resolve(ok({})),
		stop: () => {
			ops.push("stop");
			return Promise.resolve(ok({ stopped: true }));
		},
	};
	const deps: DeviceStreamDeps = {
		openDriver: async () => ok(driver),
		openStream: async () => ok({ service, close: async () => void ops.push("close-client") }),
		locatePublisher: () => ok({ path: "/bin/warden-stream", source: "helper" }),
		spawnPublisher: (argv, env) => {
			const out = pipe();
			const record: Spawned = { argv, env, stdin: [] };
			spawned.push(record);
			let resolve!: (code: number) => void;
			const exited = new Promise<number>((r) => {
				resolve = r;
			});
			kill = (code) => {
				out.end();
				resolve(code);
			};
			for (const line of script) out.push(`${line}\n`);
			const proc: PublisherProcess = {
				stdin: {
					write: (chunk) => void record.stdin.push(typeof chunk === "string" ? chunk : dec.decode(chunk)),
					end: () => {
						out.end();
						resolve(0);
					},
				},
				stdout: out.stream,
				exited,
				kill: () => resolve(143),
			};
			return proc;
		},
		input: () => stdin.stream,
		write: (bytes) => stdout.push(dec.decode(bytes)),
		config: async () => undefined,
	};
	return { deps, stdin, stdout, ops, spawned, touches, driver, kill: (code: number) => kill(code) };
}

const lines = (out: string[]) =>
	out
		.join("")
		.split("\n")
		.filter((l) => l.length > 0)
		.map((l) => JSON.parse(l) as Record<string, unknown>);

describe("warden __device-stream: refusals (one error line on stdout)", () => {
	test("--ice turn needs warden cloud: USAGE, exit 2, nothing started", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id, "--ice", "turn"];
		const w = wire();
		expect(await createDeviceStreamCommand(w.deps).run(ctx)).toBe(2);
		expect(lines(w.stdout)).toEqual([
			{ t: "error", code: "USAGE", message: expect.stringContaining("needs warden login (warden cloud)") },
		]);
		expect(w.spawned).toEqual([]);
		expect(w.ops).toEqual([]);
	});

	test("no --lease, or a bad --fps, is USAGE", async () => {
		for (const argv of [[], ["--lease", "x", "--fps", "0"], ["--lease", "x", "--fps", "61"]]) {
			const ctx = context(argv);
			const w = wire();
			expect(await createDeviceStreamCommand(w.deps).run(ctx)).toBe(2);
			expect(lines(w.stdout)[0]?.code).toBe("USAGE");
		}
	});

	test("an unknown lease or another owner's is LEASE, exit 2", async () => {
		const ctx = context(["--lease", "nope"]);
		const w = wire();
		expect(await createDeviceStreamCommand(w.deps).run(ctx)).toBe(2);
		expect(lines(w.stdout)).toEqual([{ t: "error", code: "LEASE", message: "no lease nope" }]);

		const other = context();
		other.argv = ["--lease", leaseFor(other, { owner: OTHER }).id];
		const w2 = wire();
		expect(await createDeviceStreamCommand(w2.deps).run(other)).toBe(2);
		expect(String(lines(w2.stdout)[0]?.message)).toContain("not yours");
	});

	test("a device that cannot stream is UNSUPPORTED, exit 2", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const w = wire();
		w.deps.openStream = async () => ({ success: false, error: driverError("E_UNSUPPORTED", "no display source") });
		expect(await createDeviceStreamCommand(w.deps).run(ctx)).toBe(2);
		expect(lines(w.stdout)).toEqual([{ t: "error", code: "UNSUPPORTED", message: "no display source" }]);
		expect(w.spawned).toEqual([]);

		const phone = context();
		phone.argv = ["--lease", leaseFor(phone, { id: "00008140-001A2B3C4D5E6F70" }).id];
		const w2 = wire();
		expect(await createDeviceStreamCommand(w2.deps).run(phone)).toBe(2);
		expect(lines(w2.stdout)[0]?.code).toBe("UNSUPPORTED");
	});

	test("a stream.start the helper predates is UNSUPPORTED; other start failures are SOURCE exit 1, client closed", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const w = wire();
		w.deps.openStream = async () =>
			ok({
				service: {
					start: () => Promise.resolve({ success: false, error: driverError("E_IO", "display gone") }),
					keyframe: () => Promise.resolve(ok({})),
					stats: () => Promise.resolve(ok({})),
					stop: () => Promise.resolve(ok({})),
				},
				close: async () => void w.ops.push("close-client"),
			});
		expect(await createDeviceStreamCommand(w.deps).run(ctx)).toBe(1);
		expect(lines(w.stdout)).toEqual([{ t: "error", code: "SOURCE", message: "display gone" }]);
		expect(w.ops).toEqual(["close-client"]);
	});

	test("no warden-stream to run is UNSUPPORTED before anything starts", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const w = wire();
		w.deps.locatePublisher = () => ({
			success: false,
			error: { code: "UNSUPPORTED", reason: "missing", message: "no warden-stream; warden doctor --fetch-helper" },
		});
		expect(await createDeviceStreamCommand(w.deps).run(ctx)).toBe(2);
		expect(lines(w.stdout)[0]?.code).toBe("UNSUPPORTED");
		expect(w.ops).toEqual([]);
	});
});

describe("warden __device-stream: the lease warden view names (WARDEN_VIEW_LEASE)", () => {
	/**
	 * A plain terminal's lease: `warden view`'s child resolves its own owner (ppid = the view), never this one. Its
	 * pid is another live process: one held by this process's own pid would be the shell that ran it in place.
	 */
	const terminal = Bun.spawn(["sleep", "300"], { stdio: ["ignore", "ignore", "ignore"] });
	afterAll(() => terminal.kill());
	const SHELL: Owner = { kind: "user", pid: terminal.pid, cwd: "/" };

	function shellContext(): { ctx: TestContext; leaseId: string } {
		const ctx = context();
		delete ctx.env.WARDEN_SESSION_ID;
		const leaseId = leaseFor(ctx, { owner: SHELL }).id;
		ctx.argv = ["--lease", leaseId];
		return { ctx, leaseId };
	}

	test("a kind:user lease is not this process's: refused without the marker", async () => {
		const { ctx } = shellContext();
		const w = wire();
		expect(await createDeviceStreamCommand(w.deps).run(ctx)).toBe(2);
		expect(lines(w.stdout)[0]).toMatchObject({ code: "LEASE", message: expect.stringContaining("not yours") });
	});

	test("the marker naming this lease streams it whoever owns it", async () => {
		const { ctx, leaseId } = shellContext();
		ctx.env.WARDEN_VIEW_LEASE = leaseId;
		const w = wire(['{"t":"offer","sdp":"v=0"}']);
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		await Bun.sleep(20);
		w.stdin.end();
		expect(await run).toBe(0);
		expect(lines(w.stdout).some((l) => l.t === "error")).toBe(false);
		expect(w.spawned).toHaveLength(1);
	});

	test("a marker naming another lease, or one under __host-serve, is still refused", async () => {
		const other = shellContext();
		other.ctx.env.WARDEN_VIEW_LEASE = "someone-else";
		const w = wire();
		expect(await createDeviceStreamCommand(w.deps).run(other.ctx)).toBe(2);
		expect(lines(w.stdout)[0]?.code).toBe("LEASE");

		const hosted = shellContext();
		hosted.ctx.env.WARDEN_VIEW_LEASE = hosted.leaseId;
		hosted.ctx.env.WARDEN_HOST_OWNER = JSON.stringify({ machineId: "m1", user: "u" });
		const w2 = wire();
		expect(await createDeviceStreamCommand(w2.deps).run(hosted.ctx)).toBe(2);
		expect(lines(w2.stdout)[0]?.code).toBe("LEASE");
	});
});

describe("warden __device-stream on a Linux host with no warden-stream", () => {
	const text = "live video is not available on a Linux host yet";

	test.each([
		["--check", ["--check"]],
		["a stream", ["--lease", "LEASE"]],
	])("%s refuses with one plain UNSUPPORTED line", async (_what, argv) => {
		const ctx = context();
		ctx.os = "linux";
		const lease = leaseFor(ctx, { platform: "android", id: "emulator-5554" });
		ctx.argv = argv.map((a) => (a === "LEASE" ? lease.id : a));
		const stdout: string[] = [];
		const command = createDeviceStreamCommand({
			write: (bytes) => void stdout.push(dec.decode(bytes)),
			input: () => new ReadableStream(),
			config: async () => undefined,
		});
		expect(await command.run(ctx)).toBe(2);
		expect(stdout.map((line) => JSON.parse(line))).toEqual([{ t: "error", code: "UNSUPPORTED", message: text }]);
	});
});

test("warden __device-stream --check on a Linux host names a WARDEN_STREAM_PATH publisher", async () => {
	const ctx = context(["--check"]);
	ctx.os = "linux";
	const path = `${ctx.cwd}/warden-stream`;
	await Bun.write(path, "");
	ctx.env.WARDEN_STREAM_PATH = path;
	const stdout: string[] = [];
	const command = createDeviceStreamCommand({ write: (bytes) => void stdout.push(dec.decode(bytes)) });
	expect(await command.run(ctx)).toBe(0);
	expect(stdout.map((line) => JSON.parse(line))).toEqual([
		{ t: "check", publisher: path, source: "WARDEN_STREAM_PATH" },
	]);
});

describe("warden __device-stream --check", () => {
	test("names the publisher it would run, no lease needed", async () => {
		const w = wire();
		const ctx = context(["--check"]);
		expect(await createDeviceStreamCommand(w.deps).run(ctx)).toBe(0);
		expect(lines(w.stdout)).toEqual([{ t: "check", publisher: "/bin/warden-stream", source: "helper" }]);
	});
});

describe("warden __device-stream on a direct channel (WARDEN_STREAM_TAILNET)", () => {
	const direct = (ip: string, ...argv: string[]) => {
		const ctx = context();
		ctx.env.WARDEN_STREAM_TAILNET = ip;
		ctx.env.WARDEN_STREAM_ICE_SERVERS = SECRET;
		ctx.argv = ["--lease", leaseFor(ctx).id, ...argv];
		return ctx;
	};

	test.each([
		[["--ice", "turn", "--ice-servers", SECRET], ""],
		[["--ice", "auto", "--ice-servers-stdin"], `{"t":"config","iceServers":${SECRET}}\n`],
		[[], ""],
	])("whatever ICE %j asks for: no servers, the tailnet address only", async (argv, first) => {
		const w = wire(['{"t":"offer","sdp":"v=0"}']);
		const deps = { ...w.deps, config: async () => "auto" as const };
		const run = createDeviceStreamCommand(deps).run(direct("100.101.102.103", ...argv));
		const candidate = (ip: string) => `{"t":"candidate","candidate":"candidate:1 1 udp 1 ${ip} 5000 typ host"}\n`;
		w.stdin.push(first + candidate("203.0.113.9") + candidate("100.70.0.1"));
		await Bun.sleep(20);
		w.stdin.end();
		expect(await run).toBe(0);
		expect(w.spawned[0]?.argv).toEqual([
			"/bin/warden-stream",
			"--au-socket",
			"/tmp/au.sock",
			"--ice",
			"lan",
			"--udp-addr",
			"100.101.102.103:0",
		]);
		expect(w.spawned[0]?.env.WARDEN_STREAM_ICE_SERVERS).toBeUndefined();
		expect(w.spawned[0]?.stdin).toEqual([candidate("100.70.0.1")]);
	});

	test.each(["", "192.168.1.4", "0.0.0.0"])("an address off the tailnet (%j) is refused", async (ip) => {
		const w = wire();
		expect(await createDeviceStreamCommand(w.deps).run(direct(ip))).toBe(2);
		expect(w.spawned).toEqual([]);
	});
});

describe("warden __device-stream: several viewers", () => {
	/** A context on a full device whose waits are counted, not slept; `onWait` runs in each. */
	function fullDevice(onWait: (first: { leave: () => void }) => void = () => undefined) {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const dir = viewersDir(ctx, "SIM-1");
		const [first] = Array.from({ length: MAX_VIEWERS }, (_, i) =>
			joinViewers(dir, { pid: 900_000 + i, alive: () => true })
		);
		if (!first?.success) throw new Error("no place");
		const waits: number[] = [];
		ctx.sleep = async (ms) => {
			waits.push(ms);
			onWait(first.data);
		};
		return { ctx, dir, waits };
	}
	const viewers = { pid: 1, alive: () => true };

	test("a 6th viewer waits 5 s, then is refused with VIEWERS before anything starts; the five keep their place", async () => {
		const { ctx, dir, waits } = fullDevice();
		const w = wire();
		expect(await createDeviceStreamCommand({ ...w.deps, viewers }).run(ctx)).toBe(2);
		expect(waits.reduce((a, b) => a + b, 0)).toBe(5_000);
		expect(lines(w.stdout)).toEqual([
			{ t: "error", code: "VIEWERS", message: expect.stringContaining("5 viewers are already watching") },
		]);
		expect(w.ops).toEqual([]);
		expect(w.spawned).toEqual([]);
		expect(readdirSync(dir)).toHaveLength(MAX_VIEWERS);
	});

	test("a full device is waited on: the view this one replaces on the same machine gives its place up", async () => {
		const { ctx, waits } = fullDevice((first) => first.leave());
		const w = wire(['{"t":"offer","sdp":"v=0"}']);
		const run = createDeviceStreamCommand({ ...w.deps, viewers }).run(ctx);
		for (let i = 0; i < 400 && w.spawned.length === 0; i++) await Bun.sleep(5);
		expect(w.spawned).toHaveLength(1);
		expect(waits).toHaveLength(1);
		w.stdin.end();
		expect(await run).toBe(0);
	});

	test("a viewer holds a place while it streams and gives it back when it ends", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const w = wire(['{"t":"offer","sdp":"v=0"}']);
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		for (let i = 0; i < 200 && w.spawned.length === 0; i++) await Bun.sleep(5);
		expect(readdirSync(viewersDir(ctx, "SIM-1"))).toEqual([String(process.pid)]);
		w.stdin.end();
		expect(await run).toBe(0);
		expect(readdirSync(viewersDir(ctx, "SIM-1"))).toEqual([]);
	});
});

describe("warden __device-stream: the relay", () => {
	test("starts the stream, relays the publisher, takes input and keyframes, stops on stdin EOF", async () => {
		const ctx = context();
		ctx.env.WARDEN_STREAM_ICE_SERVERS = SECRET;
		ctx.argv = ["--lease", leaseFor(ctx).id, "--fps", "30"];
		const touch = (phase: string, x: number, y: number) =>
			JSON.stringify({ t: "input", channel: "input", data: JSON.stringify({ type: "touch", phase, x, y }) });
		const w = wire([
			'{"t":"offer","sdp":"v=0"}',
			'{"t":"keyframe-request","reason":"connected"}',
			touch("down", 10, 20),
			touch("up", 10, 20),
			'{"t":"stats","fps":59.9}',
		]);
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		w.stdin.push('{"t":"answer","sdp":"x"}\n');
		await Bun.sleep(20);
		w.stdin.end();
		expect(await run).toBe(0);

		expect(lines(w.stdout).map((l) => l.t)).toEqual(["stays-running", "screen", "offer", "keyframe-request", "stats"]);
		expect(lines(w.stdout)[1]).toMatchObject({ t: "screen", platform: "ios" });
		expect(w.ops).toEqual(['start {"fps":30}', "keyframe", "stop", "close-client"]);
		expect(w.touches).toEqual(["down 10,20", "up 10,20"]);
		const [spawned] = w.spawned;
		expect(spawned?.argv).toEqual(["/bin/warden-stream", "--au-socket", "/tmp/au.sock", "--ice", "auto"]);
		expect(spawned?.stdin).toEqual(['{"t":"answer","sdp":"x"}\n']);
		expect(JSON.parse(spawned?.env.WARDEN_STREAM_ICE_SERVERS ?? "[]")[0].credential).toBe("hunter2");
		expect([...w.stdout, ...ctx.stderr, ...(spawned?.argv ?? [])].join("\n")).not.toContain("hunter2");
	});

	test("says up front that Shut down would leave a sim already running when leased on, and nothing otherwise", async () => {
		const streamed = async (bootedByOwner: boolean) => {
			const ctx = context();
			const resource = { kind: "device", platform: "ios", id: "SIM-1", name: "warden-iphone-1" } as const;
			const lease = ctx.db.insertLease({ resource, owner: ME, ttlMs: 60_000, bootedByOwner }, ctx.now());
			ctx.argv = ["--lease", lease.id];
			const w = wire();
			const run = createDeviceStreamCommand(w.deps).run(ctx);
			await Bun.sleep(20);
			w.stdin.end();
			expect(await run).toBe(0);
			return lines(w.stdout).filter((l) => l.t === "stays-running");
		};
		expect(await streamed(false)).toEqual([{ t: "stays-running", reason: "it was already running when leased" }]);
		expect(await streamed(true)).toEqual([]);
	});

	test("says up front that Shut down would delete an ephemeral sim, and nothing with WARDEN_EPHEMERAL=0", async () => {
		const streamed = async (ephemeral: string | undefined) => {
			const ctx = context();
			ctx.env.WARDEN_EPHEMERAL = ephemeral;
			ctx.db.recordDevice({ platform: "ios", id: "SIM-1", name: "warden-iphone-1" }, 0);
			ctx.argv = ["--lease", leaseFor(ctx).id];
			const w = wire();
			const run = createDeviceStreamCommand(w.deps).run(ctx);
			await Bun.sleep(20);
			w.stdin.end();
			expect(await run).toBe(0);
			return lines(w.stdout).filter((l) => l.t === "shutdown-deletes" || l.t === "stays-running");
		};
		expect(await streamed(undefined)).toEqual([{ t: "shutdown-deletes" }]);
		expect(await streamed("0")).toEqual([]);
	});

	test("once the lease is released the stream ends with a LEASE error line, exit 2, and takes no more input", async () => {
		const ctx = context();
		let now = Date.now();
		ctx.now = () => now;
		const lease = leaseFor(ctx);
		ctx.argv = ["--lease", lease.id];
		const w = wire(['{"t":"offer","sdp":"v=0"}']);
		const run = createDeviceStreamCommand({ ...w.deps, leaseCheckMs: 10 }).run(ctx);
		for (let i = 0; i < 200 && w.spawned.length === 0; i++) await Bun.sleep(5);
		await Bun.sleep(40);
		expect(w.ops).not.toContain("stop");
		ctx.db.deleteLeases([lease.id]);
		leaseFor(ctx, { owner: OTHER });
		now += LEASE_CHECK_MS; // one answer about the lease is reused this long
		expect(await run).toBe(2);
		expect(lines(w.stdout).at(-1)).toMatchObject({ t: "error", code: "LEASE" });
		expect(String(lines(w.stdout).at(-1)?.message)).toContain(`no lease ${lease.id}`);
		expect(w.ops).toContain("stop");
		expect(w.ops.at(-1)).toBe("close-client");
		w.stdin.end();
	});

	test("a stream that dies while its lease is being released says LEASE, before the lease row is gone", async () => {
		const ctx = context();
		const lease = leaseFor(ctx);
		ctx.argv = ["--lease", lease.id];
		const w = wire(['{"t":"offer","sdp":"v=0"}']);
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		for (let i = 0; i < 200 && w.spawned.length === 0; i++) await Bun.sleep(5);
		markLeaseEnding(ctx.db, lease.id, ctx.now());
		w.kill(1);
		expect(await run).toBe(2);
		expect(lines(w.stdout).at(-1)).toMatchObject({ t: "error", code: "LEASE" });
	});

	test("a stream that dies while its lease lives on is not a LEASE end", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const w = wire(['{"t":"offer","sdp":"v=0"}']);
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		for (let i = 0; i < 200 && w.spawned.length === 0; i++) await Bun.sleep(5);
		w.kill(1);
		expect(await run).toBe(1);
		expect(lines(w.stdout).some((l) => l.code === "LEASE")).toBe(false);
	});

	test("the lease warden view picked is streamed until the view ends, whatever becomes of the lease", async () => {
		const ctx = context();
		let now = Date.now();
		ctx.now = () => now;
		const lease = leaseFor(ctx, { owner: OTHER });
		ctx.env.WARDEN_VIEW_LEASE = lease.id;
		ctx.argv = ["--lease", lease.id];
		const w = wire(['{"t":"offer","sdp":"v=0"}']);
		const run = createDeviceStreamCommand({ ...w.deps, leaseCheckMs: 10 }).run(ctx);
		for (let i = 0; i < 200 && w.spawned.length === 0; i++) await Bun.sleep(5);
		await Bun.sleep(40);
		ctx.db.deleteLeases([lease.id]);
		now += LEASE_CHECK_MS;
		expect(await Promise.race([run, Bun.sleep(100).then(() => "still streaming")])).toBe("still streaming");
		w.stdin.end();
		expect(await run).toBe(0);
	});

	test("Ctrl-C (SIGINT, sent to warden view's whole group) stops the device stream before exiting", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const w = wire(['{"t":"offer","sdp":"v=0"}']);
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		for (let i = 0; i < 200 && w.spawned.length === 0; i++) await Bun.sleep(5);
		process.emit("SIGINT");
		const code = await Promise.race([run, Bun.sleep(1000).then(() => "hung")]);
		expect(code).not.toBe("hung");
		expect(w.ops).toContain("stop");
		expect(w.ops.at(-1)).toBe("close-client");
		expect(process.listenerCount("SIGINT")).toBe(0);
		w.stdin.end();
	});

	test("a signal while the stream is being set up stops it again and starts no publisher", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const w = wire();
		const health = w.driver.health.bind(w.driver);
		w.driver.health = () => {
			process.emit("SIGTERM");
			return health();
		};
		const code = await Promise.race([createDeviceStreamCommand(w.deps).run(ctx), Bun.sleep(1000).then(() => "hung")]);
		w.stdin.end();
		expect(code).toBe(0);
		expect(w.spawned).toEqual([]);
		expect(w.ops.slice(1)).toEqual(["stop", "close-client"]);
	});

	test("the signals stay handled until the driver has closed", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const w = wire();
		const handled: number[] = [];
		const close = w.driver.close.bind(w.driver);
		w.driver.close = async () => {
			handled.push(...(["SIGTERM", "SIGHUP", "SIGINT"] as const).map((s) => process.listenerCount(s)));
			await close();
		};
		w.stdin.end();
		expect(await createDeviceStreamCommand(w.deps).run(ctx)).toBe(0);
		expect(handled).toEqual([1, 1, 1]);
		expect(process.listenerCount("SIGTERM")).toBe(0);
	});

	test("--ice lan reaches the publisher; WARDEN_STREAM_ICE and the config are read in order", async () => {
		const ctx = context();
		ctx.env.WARDEN_STREAM_ICE = "lan";
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const w = wire();
		w.deps.config = async () => "auto";
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		await Bun.sleep(5);
		w.stdin.end();
		expect(await run).toBe(0);
		expect(w.spawned[0]?.argv.slice(-2)).toEqual(["--ice", "lan"]);
	});

	test("a bad WARDEN_STREAM_ICE_SERVERS is USAGE and never echoed", async () => {
		const ctx = context();
		ctx.env.WARDEN_STREAM_ICE_SERVERS = '{"credential":"hunter2"';
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const w = wire();
		expect(await createDeviceStreamCommand(w.deps).run(ctx)).toBe(2);
		expect(lines(w.stdout)[0]?.code).toBe("USAGE");
		expect([...w.stdout, ...ctx.stderr].join("\n")).not.toContain("hunter2");
	});

	test("--ice-servers-stdin reads the servers from a first config line, never forwards or echoes it", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id, "--ice-servers-stdin"];
		const w = wire(['{"t":"offer","sdp":"v=0"}']);
		w.stdin.push(`${JSON.stringify({ t: "config", iceServers: JSON.parse(SECRET) })}\n`);
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		w.stdin.push('{"t":"answer","sdp":"x"}\n');
		await Bun.sleep(20);
		w.stdin.end();
		expect(await run).toBe(0);
		const [spawned] = w.spawned;
		expect(JSON.parse(spawned?.env.WARDEN_STREAM_ICE_SERVERS ?? "[]")[0].credential).toBe("hunter2");
		expect(spawned?.stdin).toEqual(['{"t":"answer","sdp":"x"}\n']);
		expect([...w.stdout, ...ctx.stderr, ...(spawned?.argv ?? [])].join("\n")).not.toContain("hunter2");
	});

	test("--ice turn with servers on stdin runs the publisher relay only (warden view's warden cloud TURN)", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id, "--ice", "turn", "--ice-servers-stdin"];
		const w = wire(['{"t":"offer","sdp":"v=0"}']);
		w.stdin.push(`${JSON.stringify({ t: "config", iceServers: JSON.parse(SECRET) })}\n`);
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		await Bun.sleep(20);
		w.stdin.end();
		expect(await run).toBe(0);
		const argv = w.spawned[0]?.argv ?? [];
		expect(argv.slice(argv.indexOf("--ice"), argv.indexOf("--ice") + 2)).toEqual(["--ice", "turn"]);
		expect([...w.stdout, ...ctx.stderr, ...argv].join("\n")).not.toContain("hunter2");
	});

	test("--ice-servers-stdin without a good config line is USAGE, never echoed, nothing started", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id, "--ice-servers-stdin"];
		const w = wire();
		w.stdin.push('{"t":"config","iceServers":"hunter2"}\n');
		expect(await createDeviceStreamCommand(w.deps).run(ctx)).toBe(2);
		expect(lines(w.stdout)[0]?.code).toBe("USAGE");
		expect(w.spawned).toEqual([]);
		expect([...w.stdout, ...ctx.stderr].join("\n")).not.toContain("hunter2");
	});

	test("a frame the device can't take comes back as an input-error line without its text", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id];
		const frame = (data: object) => JSON.stringify({ t: "input", channel: "input", data: JSON.stringify(data) });
		const w = wire([frame({ type: "input", text: "secret-text", clearFirst: true }), frame({ type: "teleport" })]);
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		await Bun.sleep(20);
		w.stdin.end();
		expect(await run).toBe(0);
		const errors = lines(w.stdout).filter((l) => l.t === "input-error");
		expect(errors.map((l) => l.type)).toEqual(["input", "teleport"]);
		expect(w.stdout.join("")).not.toContain("secret-text");
	});

	test("--watch applies no input: touches come back refused", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id, "--watch"];
		const touch = JSON.stringify({
			t: "input",
			channel: "input",
			data: JSON.stringify({ type: "touch", phase: "down", x: 1, y: 1 }),
		});
		const w = wire([touch]);
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		await Bun.sleep(20);
		w.stdin.end();
		expect(await run).toBe(0);
		expect(w.touches).toEqual([]);
		expect(lines(w.stdout).filter((l) => l.t === "input-error")).toEqual([
			{ t: "input-error", type: "touch", message: "watch only (warden view --watch)" },
		]);
	});

	test("a condition frame is applied, recorded on the lease and answered with one conditions line", async () => {
		const ctx = context();
		const lease = leaseFor(ctx);
		ctx.argv = ["--lease", lease.id];
		const frame = (data: object) => JSON.stringify({ t: "input", channel: "input", data: JSON.stringify(data) });
		const w = wire([
			frame({ type: "condition", id: "c1", set: { area: "a11y", op: { reduceMotion: true } } }),
			frame({ type: "conditionsQuery", id: "q1" }),
		]);
		const port = Object.create(w.driver, { close: { value: async () => undefined } });
		w.deps.conditions = { open: async () => ok(port) };
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		await Bun.sleep(200);
		w.stdin.end();
		expect(await run).toBe(0);
		const out = lines(w.stdout);
		expect(out.filter((l) => l.t === "conditions").map((l) => [l.id, l.changed])).toEqual([
			["c1", ["a11y"]],
			["q1", ["a11y"]],
		]);
		expect(out.filter((l) => l.t === "input-error")).toEqual([]);
		expect(ctx.db.getLease(lease.id)).toBeDefined();
	});

	test("--watch refuses condition frames as input-error", async () => {
		const ctx = context();
		ctx.argv = ["--lease", leaseFor(ctx).id, "--watch"];
		const w = wire([
			JSON.stringify({ t: "input", channel: "input", data: JSON.stringify({ type: "conditionsQuery", id: "q" }) }),
		]);
		const run = createDeviceStreamCommand(w.deps).run(ctx);
		await Bun.sleep(50);
		w.stdin.end();
		expect(await run).toBe(0);
		expect(lines(w.stdout).filter((l) => l.t === "conditions")).toEqual([]);
		expect(lines(w.stdout).filter((l) => l.t === "input-error")).toEqual([
			{ t: "input-error", type: "conditionsQuery", message: "watch only (warden view --watch)" },
		]);
	});
});
