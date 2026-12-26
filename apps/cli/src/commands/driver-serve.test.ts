import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getInstall, recordInstall } from "@delacour/warden-core/builds/cache";
import type { NativeLogDeps } from "@delacour/warden-e2e/devtools/native-log";
import { el, fakeDriver, snapshotOf } from "@delacour/warden-e2e/driver/driver.testing";
import type { Driver } from "@delacour/warden-e2e/driver/driver.types";
import type { TransportFactory } from "@delacour/warden-e2e/driver/ios/simd-transport";
import { connectRemoteDriver } from "@delacour/warden-e2e/driver/remote/remote-client";
import { SCREENSHOT_MAX_BYTES } from "@delacour/warden-e2e/driver/remote/remote-protocol";
import { ok, type Result } from "@delacour/warden-types/result";
import type { UiDevice } from "../agent-ui/device";
import { fakeExec, type TestContext, testContext } from "../testing";
import { createDriverServeCommand, type DriverServeDeps, LEASE_CHECK_MS } from "./driver-serve";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const ME = { kind: "agent", sessionId: "me", cwd: "/" } as const;
const OTHER = { kind: "agent", sessionId: "other", cwd: "/" } as const;

function context(argv: string[]): TestContext {
	const ctx = testContext(argv);
	ctx.env.WARDEN_SESSION_ID = "me";
	ctxs.push(ctx);
	return ctx;
}

type Wired = { deps: DriverServeDeps; transport: TransportFactory; opened: UiDevice[] };

/** The command's stdin/stdout as in-memory pipes, and a transport for the client end. */
function wire(driver: Driver): Wired {
	const toServer = new TransformStream<Uint8Array, Uint8Array>();
	const toClient = new TransformStream<Uint8Array, Uint8Array>();
	const out = toClient.writable.getWriter();
	const opened: UiDevice[] = [];
	const deps: DriverServeDeps = {
		openDriver: async (_ctx, device): Promise<Result<Driver, string>> => {
			opened.push(device);
			return ok(driver);
		},
		input: () => toServer.readable,
		write: (bytes) => {
			void out.write(bytes);
		},
	};
	const transport: TransportFactory = async (handlers) => {
		const writer = toServer.writable.getWriter();
		const reader = toClient.readable.getReader();
		const decoder = new TextDecoder();
		let buffered = "";
		void (async () => {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buffered += decoder.decode(value);
				for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
					handlers.onLine(buffered.slice(0, nl));
					buffered = buffered.slice(nl + 1);
				}
			}
			handlers.onClose({ exitCode: 0, stderrTail: [] });
		})();
		const encoder = new TextEncoder();
		return {
			success: true,
			data: {
				send: (data) => void writer.write(encoder.encode(data)),
				close: async () => void (await writer.close().catch(() => undefined)),
			},
		};
	};
	return { deps, transport, opened };
}

const screen = snapshotOf([el("button", { id: "go", label: "Go" })], { platform: "ios" });

describe("warden __driver-serve", () => {
	test("--lease is required", async () => {
		const ctx = context([]);
		const { deps } = wire(fakeDriver({ screens: [screen] }));
		expect(await createDriverServeCommand(deps).run(ctx)).toBe(1);
	});

	test("an unknown lease exits 2 and serves nothing", async () => {
		const ctx = context(["--lease", "nope"]);
		const { deps, opened } = wire(fakeDriver({ screens: [screen] }));
		expect(await createDriverServeCommand(deps).run(ctx)).toBe(2);
		expect(opened).toEqual([]);
		expect(ctx.stderr.join("\n")).toContain("no lease nope");
	});

	test("app.install forgets the host's record of the build it replaces", async () => {
		const ctx = context([]);
		const lease = ctx.db.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "U1", name: "iphone" }, owner: ME, ttlMs: 60_000 },
			ctx.now()
		);
		ctx.argv = ["--lease", lease.id];
		const uploaded = join(ctx.env.WARDEN_HOME ?? "", "uploads", "a".repeat(64), "Demo.app");
		mkdirSync(uploaded, { recursive: true });
		writeFileSync(join(uploaded, "Info.plist"), "plist");
		ctx.exec = fakeExec([["plutil -extract CFBundleIdentifier", { stdout: "com.demo\n" }]]);
		for (const bundleId of ["com.demo", "com.other"]) {
			recordInstall(ctx.db, { platform: "ios", deviceId: "U1", bundleId, hash: "K", installedAt: 1 });
		}
		const driver = fakeDriver({ screens: [screen] });
		const { deps, transport } = wire(driver);
		const served = createDriverServeCommand(deps).run(ctx);
		const client = await connectRemoteDriver({ transport, label: "pipe", readyTimeoutMs: 5000 });
		if (!client.success) throw new Error(client.error.message);
		const done = await client.data.driver().app.install(uploaded);
		expect(done.success ? "installed" : done.error.message).toBe("installed");
		expect(driver.calls.some((c) => c.method === "app.install")).toBe(true);
		expect(getInstall(ctx.db, "ios", "U1", "com.demo")).toBeUndefined();
		expect(getInstall(ctx.db, "ios", "U1", "com.other")).toBeDefined();
		await client.data.close();
		await served;
	});

	test("the client follows capabilities the served driver narrows mid-connection", async () => {
		const ctx = context([]);
		const lease = ctx.db.insertLease(
			{
				resource: { kind: "device", platform: "android", id: "emulator-5554", name: "pixel" },
				owner: ME,
				ttlMs: 60_000,
			},
			ctx.now()
		);
		ctx.argv = ["--lease", lease.id];
		const fake = fakeDriver({ screens: [screen] });
		let pinch = true;
		// as the Android driver does: a getter, narrower once it gives up on its resident server
		const driver: Driver = Object.defineProperty({ ...fake }, "capabilities", {
			enumerable: true,
			get: () => ({ ...fake.capabilities, pinch }),
		});
		const { deps, transport } = wire(driver);
		const served = createDriverServeCommand(deps).run(ctx);
		const client = await connectRemoteDriver({ transport, label: "pipe", readyTimeoutMs: 5000 });
		if (!client.success) throw new Error(client.error.message);
		const remote = client.data.driver();
		expect(remote.capabilities.pinch).toBe(true);
		pinch = false;
		await remote.snapshot();
		expect(remote.capabilities.pinch).toBe(false);
		await client.data.close();
		await served;
	});

	test("another owner's lease exits 2", async () => {
		const ctx = context([]);
		const lease = ctx.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "SIM-1", name: "warden-iphone-1" },
				owner: OTHER,
				ttlMs: 60_000,
			},
			ctx.now()
		);
		ctx.argv = ["--lease", lease.id];
		const { deps, opened } = wire(fakeDriver({ screens: [screen] }));
		expect(await createDriverServeCommand(deps).run(ctx)).toBe(2);
		expect(opened).toEqual([]);
		expect(ctx.stderr.join("\n")).toContain("not yours");
	});

	test("a lease that is not a device exits 2", async () => {
		const ctx = context([]);
		const lease = ctx.db.insertLease({ resource: { kind: "port", port: 9000 }, owner: ME, ttlMs: 60_000 }, ctx.now());
		ctx.argv = ["--lease", lease.id];
		const { deps } = wire(fakeDriver({ screens: [screen] }));
		expect(await createDriverServeCommand(deps).run(ctx)).toBe(2);
	});

	test("a failed driver open exits 3", async () => {
		const ctx = context([]);
		const lease = ctx.db.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "SIM-1", name: "warden-iphone-1" }, owner: ME, ttlMs: 60_000 },
			ctx.now()
		);
		ctx.argv = ["--lease", lease.id];
		const { deps } = wire(fakeDriver({ screens: [screen] }));
		deps.openDriver = async () => ({ success: false, error: "no helper" });
		expect(await createDriverServeCommand(deps).run(ctx)).toBe(3);
	});

	test("serves the leased device's driver on stdio until the client goes away", async () => {
		const ctx = context([]);
		const lease = ctx.db.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "SIM-1", name: "warden-iphone-1" }, owner: ME, ttlMs: 60_000 },
			ctx.now()
		);
		ctx.argv = ["--lease", lease.id];
		const driver = fakeDriver({ screens: [screen], platform: "ios", id: "SIM-1" });
		const { deps, transport, opened } = wire(driver);
		const exit = createDriverServeCommand(deps).run(ctx);
		const client = await connectRemoteDriver({ transport, label: "pipe", readyTimeoutMs: 5000 });
		if (!client.success) throw new Error(client.error.message);
		expect(client.data.ready.id).toBe("SIM-1");
		expect(await client.data.driver().tap({ x: 1, y: 2 })).toEqual({ success: true, data: undefined });
		await client.data.close();
		expect(await exit).toBe(0);
		expect(opened.map((d) => [d.udid, d.platform])).toEqual([["SIM-1", "ios"]]);
		expect(driver.callsOf("tap")).toHaveLength(1);
		expect(ctx.stdout).toEqual([]);
	});

	test("a screenshot over the limit is refused here, not sent", async () => {
		const ctx = context([]);
		const lease = ctx.db.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "SIM-1", name: "warden-iphone-1" }, owner: ME, ttlMs: 60_000 },
			ctx.now()
		);
		ctx.argv = ["--lease", lease.id];
		const driver: Driver = {
			...fakeDriver({ screens: [screen] }),
			screenshot: async () => ({ success: true, data: { png: new Uint8Array(SCREENSHOT_MAX_BYTES + 1) } }),
		};
		const { deps, transport } = wire(driver);
		const exit = createDriverServeCommand(deps).run(ctx);
		const client = await connectRemoteDriver({ transport, label: "pipe", readyTimeoutMs: 5000 });
		if (!client.success) throw new Error(client.error.message);
		expect(await client.data.request("screenshot")).toMatchObject({
			success: false,
			error: { code: "E_IO", detail: { reason: "oversize", bytes: SCREENSHOT_MAX_BYTES + 1 } },
		});
		await client.data.close();
		await exit;
	});

	describe("nativeLog.window", () => {
		const hostLog: NativeLogDeps = {
			exec: fakeExec([
				["xcrun simctl get_app_container SIM-1 com.demo app", { stdout: "/data/Demo.app\n" }],
				["plutil -extract CFBundleExecutable", { stdout: "Demo\n" }],
				["xcrun simctl spawn SIM-1 log show", { stdout: "boom\n" }],
			]),
			adb: "adb",
			fs: { listReports: () => [], copy: () => {}, write: () => {} },
			reportsDir: "/r",
		};

		async function serving(over: { nativeLog?: NativeLogDeps; acquiredAt?: number } = {}) {
			const ctx = context([]);
			const lease = ctx.db.insertLease(
				{
					resource: { kind: "device", platform: "ios", id: "SIM-1", name: "warden-iphone-1" },
					owner: ME,
					ttlMs: 60_000,
				},
				over.acquiredAt ?? ctx.now()
			);
			ctx.argv = ["--lease", lease.id];
			const { deps, transport } = wire(fakeDriver({ screens: [screen], platform: "ios", id: "SIM-1" }));
			const exit = createDriverServeCommand({ ...deps, nativeLog: over.nativeLog ?? hostLog }).run(ctx);
			const client = await connectRemoteDriver({ transport, label: "pipe", readyTimeoutMs: 5000 });
			if (!client.success) throw new Error(client.error.message);
			const end = async () => {
				await client.data.close();
				await exit;
			};
			return { ctx, lease, client: client.data, end };
		}

		const refused = { success: false, error: { code: "E_BAD_REQUEST", detail: { reason: "not_leased" } } };

		test("answers the app's log on the leased device", async () => {
			const { client, end } = await serving();
			const answered = await client.driver().deviceLog({ app: "com.demo", lastMs: 1000 });
			expect(answered).toMatchObject({ success: true, data: { log: "boom\n", reports: [] } });
			await end();
		});

		test("reads no further back than the lease, whatever window is asked", async () => {
			const calls: string[][] = [];
			const nativeLog = {
				...hostLog,
				exec: fakeExec(
					[
						["xcrun", { stdout: "Demo\n" }],
						["plutil", { stdout: "Demo\n" }],
					],
					calls
				),
			};
			const { client, end } = await serving({ nativeLog, acquiredAt: Date.now() - 30_000 });
			await client.driver().deviceLog({ app: "com.demo", lastMs: 3_600_000 });
			const show = calls.find((c) => c.includes("show")) ?? [];
			const last = Number.parseInt(show[show.indexOf("--last") + 1] ?? "", 10);
			expect(last).toBeGreaterThanOrEqual(30);
			expect(last).toBeLessThan(60);
			await end();
		});

		// a newer laptop's field: an older host must answer as before, not refuse
		test("ignores a request field it does not know", async () => {
			const { client, end } = await serving();
			const params = { device: "SIM-1", app: "com.demo", lastMs: 1000, fromALaterWarden: true };
			expect(await client.request("nativeLog.window", params)).toMatchObject({ success: true });
			await end();
		});

		test("refuses a device that is not the session's lease", async () => {
			const { client, end } = await serving();
			const params = { device: "SIM-2", app: "com.demo", lastMs: 1000 };
			expect(await client.request("nativeLog.window", params)).toMatchObject(refused);
			await end();
		});

		test("refuses once the lease is gone", async () => {
			const { ctx, lease, client, end } = await serving();
			ctx.db.deleteLeases([lease.id]);
			expect(await client.driver().deviceLog({ app: "com.demo", lastMs: 1000 })).toMatchObject({
				success: false,
				error: { code: "E_BAD_REQUEST", detail: { reason: "lease_lost" } },
			});
			await end();
		});
	});
});

describe("a served channel and its lease", () => {
	const HOST_A = { kind: "host", machineId: "aaaa", user: "alice", org: "org1" } as const;
	const HOST_B = { kind: "host", machineId: "bbbb", user: "bob", org: "org1" } as const;
	const resource = { kind: "device", platform: "ios", id: "U1", name: "iphone" } as const;
	const secret = snapshotOf([el("textfield", { id: "password", label: "Password", value: "bob's secret" })], {
		platform: "ios",
	});

	async function served(ttlMs = 60_000) {
		const ctx = testContext([]);
		ctxs.push(ctx);
		let now = 1_000_000;
		ctx.now = () => now;
		ctx.env.WARDEN_HOST_OWNER = JSON.stringify({ machineId: "aaaa", user: "alice", org: "org1" });
		const mine = ctx.db.insertLease({ resource, owner: HOST_A, ttlMs }, ctx.now());
		ctx.argv = ["--lease", mine.id];
		const driver = fakeDriver({ screens: [secret] });
		const { deps, transport } = wire(driver);
		const exit = createDriverServeCommand(deps).run(ctx);
		const client = await connectRemoteDriver({ transport, label: "pipe", readyTimeoutMs: 5000 });
		if (!client.success) throw new Error(client.error.message);
		const advance = (ms: number) => {
			now += ms;
		};
		return { ctx, mine, driver, exit, remote: client.data.driver(), advance };
	}

	test("an op after the lease is released is refused and the channel ends, whoever holds the device next", async () => {
		const s = await served();
		expect((await s.remote.snapshot()).success).toBe(true);
		s.ctx.db.deleteLeases([s.mine.id]);
		s.ctx.db.insertLease({ resource, owner: HOST_B, ttlMs: 60_000 }, s.ctx.now());
		s.advance(LEASE_CHECK_MS);
		const calls = s.driver.calls.length;
		const snap = await s.remote.snapshot();
		expect(snap.success).toBe(false);
		if (!snap.success) expect(snap.error.detail).toMatchObject({ reason: "lease_lost" });
		expect(s.driver.calls.length).toBe(calls);
		expect(await s.exit).toBe(2);
		expect(s.ctx.stderr.join("\n")).toContain(`no lease ${s.mine.id}`);
	});

	test("an op after the lease expired is refused", async () => {
		const s = await served(5_000);
		expect((await s.remote.snapshot()).success).toBe(true);
		s.advance(6_000);
		expect((await s.remote.snapshot()).success).toBe(false);
		expect(await s.exit).toBe(2);
		expect(s.ctx.stderr.join("\n")).toContain("has expired");
	});

	test("the lease is read from the store at most once a second", async () => {
		const s = await served();
		const store = s.ctx.store();
		let reads = 0;
		const getLease = store.getLease.bind(store);
		store.getLease = (id) => {
			reads += 1;
			return getLease(id);
		};
		for (let i = 0; i < 5; i++) expect((await s.remote.snapshot()).success).toBe(true);
		expect(reads).toBe(1);
		s.advance(LEASE_CHECK_MS);
		expect((await s.remote.snapshot()).success).toBe(true);
		expect(reads).toBe(2);
		await s.remote.close();
		expect(await s.exit).toBe(0);
	});
});
