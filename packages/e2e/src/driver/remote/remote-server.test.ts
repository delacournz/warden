import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { el, type FakeDriver, fakeDriver, snapshotOf } from "../driver.testing";
import { MAX_LINE_BYTES } from "../ios/simd-protocol";
import { APP_OPS, DRIVER_OPS, LOG_OPS, OPTIONAL_OPS, STREAM_OPS } from "./remote-protocol";
import {
	ARG_POLICY,
	checkArgs,
	type PathRoots,
	type StdioDriverServer,
	type StreamService,
	serveDriverStdio,
} from "./remote-server";

const servers: StdioDriverServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) await server.stop();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const screen = snapshotOf([el("button", { id: "go", label: "Go" })], { platform: "ios" });
const HASH = "a".repeat(64);

type Reply = { id: number; result: { success: boolean; data?: unknown; error?: { code: string; message: string } } };

type Rig = {
	driver: FakeDriver;
	roots: PathRoots;
	/** a scratch dir outside both roots */
	outside: string;
	request(op: string, args: unknown[]): Promise<Reply>;
	/** bytes straight onto the wire */
	raw(text: string): void;
	streamStarts: Record<string, unknown>[];
	finished: Promise<void>;
};

/** A served fake driver on in-memory pipes, its roots in a fresh tmp dir, raw requests straight onto the wire. */
function rig(o: { maxQueued?: number; maxLineBytes?: number; hang?: Promise<never>; held?: () => boolean } = {}): Rig {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "remote-policy-")));
	dirs.push(base);
	const roots: PathRoots = { uploads: join(base, "home", "uploads"), staging: join(base, "home", "camera", "SIM-1") };
	mkdirSync(roots.uploads, { recursive: true });
	mkdirSync(roots.staging, { recursive: true });
	const outside = join(base, "outside");
	mkdirSync(outside);
	const driver = fakeDriver({
		screens: [screen],
		platform: "ios",
		id: "SIM-1",
		onCall: (call) => (call.method === "screenshot" ? { data: { png: new Uint8Array([1, 2, 3]) } } : undefined),
	});
	if (o.hang !== undefined) {
		const hang = o.hang;
		Object.assign(driver, { health: () => hang });
	}
	const streamStarts: Record<string, unknown>[] = [];
	const stream: StreamService = {
		start: async (params) => {
			streamStarts.push(params);
			return { success: true, data: { started: true } };
		},
		keyframe: async () => ({ success: true, data: null }),
		stats: async () => ({ success: true, data: null }),
		stop: async () => ({ success: true, data: null }),
	};
	const toServer = new TransformStream<Uint8Array, Uint8Array>();
	const toClient = new TransformStream<Uint8Array, Uint8Array>();
	const serverOut = toClient.writable.getWriter();
	const server = serveDriverStdio({
		driver,
		stream,
		pathRoots: roots,
		...(o.maxQueued !== undefined ? { maxQueued: o.maxQueued } : {}),
		...(o.maxLineBytes !== undefined ? { maxLineBytes: o.maxLineBytes } : {}),
		...(o.held !== undefined ? { held: o.held } : {}),
		// a hung op never settles: stop() must not wait out its 5 s default, which is also bun's hook timeout
		...(o.hang !== undefined ? { stopWaitMs: 50 } : {}),
		input: toServer.readable,
		write: (bytes) => {
			void serverOut.write(bytes);
		},
	});
	servers.push(server);
	const waiting = new Map<number, (reply: Reply) => void>();
	void (async () => {
		const reader = toClient.readable.getReader();
		const decoder = new TextDecoder();
		let buffered = "";
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			buffered += decoder.decode(value);
			for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
				const message = JSON.parse(buffered.slice(0, nl)) as Partial<Reply>;
				buffered = buffered.slice(nl + 1);
				if (typeof message.id === "number") waiting.get(message.id)?.(message as Reply);
			}
		}
	})();
	const writer = toServer.writable.getWriter();
	const encoder = new TextEncoder();
	let next = 1;
	return {
		driver,
		roots,
		outside,
		streamStarts,
		finished: server.finished,
		raw(text) {
			void writer.write(encoder.encode(text));
		},
		request(op, args) {
			const id = next++;
			const reply = new Promise<Reply>((resolve) => waiting.set(id, resolve));
			void writer.write(encoder.encode(`${JSON.stringify({ id, op, args })}\n`));
			return reply;
		},
	};
}

function upload(r: Rig, name = "Example.app"): string {
	const dir = join(r.roots.uploads, HASH, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "Info.plist"), "x");
	return dir;
}

function staged(r: Rig, name: string): string {
	const path = join(r.roots.staging, name);
	writeFileSync(path, "x");
	return path;
}

function expectRefused(reply: Reply): void {
	expect(reply.result.success).toBe(false);
	expect(reply.result.error?.code).toBe("E_BAD_REQUEST");
}

describe("served driver argument policy", () => {
	test("every served op has a policy entry", () => {
		const served = [...DRIVER_OPS, ...OPTIONAL_OPS, ...APP_OPS.map((op) => `app.${op}`), ...STREAM_OPS, ...LOG_OPS];
		expect(Object.keys(ARG_POLICY).sort()).toEqual([...served].sort());
	});

	const refusals: { what: string; op: string; args: (r: Rig) => unknown[]; method: string }[] = [
		{ what: "screenshot with a path", op: "screenshot", args: () => [{ path: "/tmp/x" }], method: "screenshot" },
		{ what: "install of a system file", op: "app.install", args: () => ["/etc/passwd"], method: "app.install" },
		{
			what: "install outside uploads",
			op: "app.install",
			args: (r) => [staged(r, "Other.app")],
			method: "app.install",
		},
		{
			what: "install of an in-flight scratch tree",
			op: "app.install",
			args: (r) => {
				const dir = join(r.roots.uploads, ".recv-1234", "Example.app");
				mkdirSync(dir, { recursive: true });
				return [dir];
			},
			method: "app.install",
		},
		{
			what: "install through ..",
			op: "app.install",
			args: (r) => [`${join(r.roots.uploads, HASH)}/../../../etc/passwd`],
			method: "app.install",
		},
		{
			what: "install of a missing upload",
			op: "app.install",
			args: (r) => [join(r.roots.uploads, HASH, "Gone.app")],
			method: "app.install",
		},
		{ what: "install with no path", op: "app.install", args: () => [42], method: "app.install" },
		{
			what: "camera from a system file",
			op: "camera",
			args: () => [{ back: { kind: "image", path: "/etc/hosts" } }],
			method: "camera",
		},
		{
			what: "camera from an upload",
			op: "camera",
			args: (r) => [{ front: { kind: "image", path: join(upload(r), "Info.plist") } }],
			method: "camera",
		},
		{
			what: "gpx from a system file",
			op: "location",
			args: () => [{ kind: "gpx", path: "/etc/hosts" }],
			method: "location",
		},
		{
			what: "an undeclared path-like key",
			op: "tap",
			args: () => [{ x: 1, y: 2 }, { path: "/etc/hosts" }],
			method: "tap",
		},
		{
			what: "an undeclared nested file key",
			op: "network",
			args: () => [{ kind: "online", configFile: "/etc/hosts" }],
			method: "network",
		},
	];

	for (const { what, op, args, method } of refusals) {
		test(`refused: ${what}`, async () => {
			const r = rig();
			expectRefused(await r.request(op, args(r)));
			expect(r.driver.callsOf(method as Parameters<FakeDriver["callsOf"]>[0])).toEqual([]);
		});
	}

	test("stream.start with a path is refused and the stream is never started", async () => {
		const r = rig();
		expectRefused(await r.request("stream.start", [{ path: "/etc/passwd" }]));
		expect(r.streamStarts).toEqual([]);
		const ok = await r.request("stream.start", [{ fps: 30 }]);
		expect(ok.result.success).toBe(true);
		expect(r.streamStarts).toEqual([{ fps: 30 }]);
	});

	test("a path that escapes through a symlink is refused", async () => {
		const r = rig();
		writeFileSync(join(r.outside, "secret.png"), "x");
		symlinkSync(join(r.outside, "secret.png"), join(r.roots.staging, "feed.png"));
		expectRefused(await r.request("camera", [{ back: { kind: "image", path: join(r.roots.staging, "feed.png") } }]));
		symlinkSync(r.outside, join(r.roots.uploads, HASH));
		mkdirSync(join(r.outside, "Example.app"));
		expectRefused(await r.request("app.install", [join(r.roots.uploads, HASH, "Example.app")]));
		expect(r.driver.callsOf("camera")).toEqual([]);
		expect(r.driver.callsOf("app.install")).toEqual([]);
	});

	test("a symlinked root is followed before containment is checked", async () => {
		const r = rig();
		const app = upload(r);
		const linked = join(r.outside, "uploads-link");
		symlinkSync(r.roots.uploads, linked);
		const reply = await r.request("app.install", [join(linked, HASH, "Example.app")]);
		expect(reply.result.success).toBe(true);
		expect(r.driver.callsOf("app.install")).toEqual([{ method: "app.install", path: app }]);
	});

	test("an upload installs, with the resolved path", async () => {
		const r = rig();
		const app = upload(r);
		const reply = await r.request("app.install", [app]);
		expect(reply.result.success).toBe(true);
		expect(r.driver.callsOf("app.install")).toEqual([{ method: "app.install", path: app }]);
	});

	test("a staged camera feed and gpx file are passed through", async () => {
		const r = rig();
		const feed = staged(r, "back-123.png");
		const gpx = staged(r, "run.gpx");
		const cam = await r.request("camera", [{ back: { kind: "image", path: feed } }, { bundleId: "com.example" }]);
		expect(cam.result.success).toBe(true);
		expect(r.driver.callsOf("camera")[0]).toMatchObject({ op: { back: { kind: "image", path: feed } } });
		expect((await r.request("camera", [null])).result.success).toBe(true);
		const loc = await r.request("location", [{ kind: "gpx", path: gpx, speedMps: 3 }]);
		expect(loc.result.success).toBe(true);
		expect(r.driver.callsOf("location")[0]).toMatchObject({ op: { kind: "gpx", path: gpx, speedMps: 3 } });
		expect((await r.request("location", [{ kind: "point", lat: 1, lon: 2 }])).result.success).toBe(true);
	});

	test("a screenshot without a path answers the bytes", async () => {
		const r = rig();
		const reply = await r.request("screenshot", [{ scale: 0.5 }]);
		expect(reply.result).toEqual({ success: true, data: { pngBase64: Buffer.from([1, 2, 3]).toString("base64") } });
	});

	test("a push payload is the app's data, not a host path", async () => {
		const r = rig();
		const reply = await r.request("push", [{ aps: { alert: "hi" }, path: "/inbox" }]);
		expect(reply.result.success).toBe(true);
	});

	test("ordinary ops still work", async () => {
		const r = rig();
		expect((await r.request("tap", [{ x: 1, y: 2 }])).result.success).toBe(true);
		expect((await r.request("app.launch", ["com.example", { env: { DATA_PATH: "/x" } }])).result.success).toBe(true);
	});

	test("a launch's env and args are the app's data, whatever their names", async () => {
		const r = rig();
		const env = { PROFILE: "dev", EXPO_PROFILE: "x", LOGDIR: "/tmp", DATAPATH: "/x", configFile: "a.json", path: "/p" };
		const reply = await r.request("app.launch", ["com.example", { env, args: ["-file", "/x"], relaunch: true }]);
		expect(reply.result.success).toBe(true);
		expect(r.driver.callsOf("app.launch")).toHaveLength(1);
	});

	test("upper-case keys are not path-like", async () => {
		const r = rig();
		expect(
			(
				await r.request("tap", [
					{ x: 1, y: 2 },
					{ PROFILE: 1, LOGDIR: 2 },
				])
			).result.success
		).toBe(true);
	});

	test("readA11y takes a real wire snapshot", async () => {
		const r = rig();
		const { flat: _flat, ...wire } = screen;
		const reply = await r.request("readA11y", [wire]);
		// the fake driver has no readA11y: the refusal must be that, not the argument policy
		expect(reply.result.error?.message ?? "").toBe("the served driver has no `readA11y`");
	});
});

/**
 * Every parameter or field named like a path in the types the served driver takes. A new one fails this test until
 * it is listed here with the op that carries it, and that op has a policy that checks it.
 */
const KNOWN_PATH_PARAMS: Record<string, string> = {
	"driver.types.ts: install(path: string): DriverResult<void>;": "app.install",
	"driver.types.ts: screenshot(opts?: { path?: string; scale?: number }): DriverResult<{ path?: string; png?: Uint8Array }>;":
		"screenshot",
	'conditions.types.ts: | { kind: "gpx"; path: string; speedMps?: number }': "location",
	'conditions.types.ts: export type CameraFeed = { kind: "image"; path: string } | { kind: "video"; path: string; loop: boolean };':
		"camera",
};

/** Each code line of `file` (comments skipped) that has a parameter or field named like a path, as `name: line`. */
function pathLikeLines(name: string, file: string): string[] {
	return readFileSync(file, "utf8")
		.split("\n")
		.map((raw) => raw.trim())
		.filter((line) => !line.startsWith("*") && !line.startsWith("/"))
		.filter((line) => /\b\w*(?:path|Path|file|File|dir|Dir)\??\s*:/.test(line))
		.map((line) => `${name}: ${line}`);
}

describe("path-like parameters of served driver methods", () => {
	test("each one is known and its op has a path policy", () => {
		const root = join(import.meta.dir, "..");
		const files = {
			"driver.types.ts": join(root, "driver.types.ts"),
			"conditions.types.ts": join(root, "..", "..", "..", "core", "src", "conditions", "conditions.types.ts"),
		};
		const found = Object.entries(files).flatMap(([name, file]) => pathLikeLines(name, file));
		expect([...new Set(found)].sort()).toEqual(Object.keys(KNOWN_PATH_PARAMS).sort());
		for (const op of Object.values(KNOWN_PATH_PARAMS)) {
			expect(ARG_POLICY[op as keyof typeof ARG_POLICY].kind).not.toBe("plain");
		}
	});
});

describe("served driver limits", () => {
	test("past the queue bound a request is refused at once; the ones queued still run", async () => {
		const r = rig({ maxQueued: 2, hang: new Promise<never>(() => undefined) });
		void r.request("health", []);
		void r.request("snapshot", []);
		const third = await r.request("snapshot", []);
		expect(third.result.success).toBe(false);
		expect(third.result.error?.code).toBe("E_BAD_REQUEST");
		expect(third.result.error?.message).toContain("busy");
	});

	test("the bound is per server, freed as ops finish", async () => {
		const r = rig({ maxQueued: 1 });
		for (let i = 0; i < 3; i++) expect((await r.request("snapshot", [])).result.success).toBe(true);
	});

	test("a line past the cap drops the client instead of buffering it", async () => {
		const r = rig({ maxLineBytes: 64 });
		r.raw(`${"x".repeat(200)}\n`);
		const after = await Promise.race([r.request("snapshot", []), Bun.sleep(200).then(() => "dropped" as const)]);
		expect(after).toBe("dropped");
	});

	test("with no maxLineBytes the cap is MAX_LINE_BYTES", async () => {
		const r = rig();
		r.raw(`${"x".repeat(MAX_LINE_BYTES + 1)}\n`);
		const after = await Promise.race([r.request("snapshot", []), Bun.sleep(500).then(() => "dropped" as const)]);
		expect(after).toBe("dropped");
	});
});

describe("a served driver whose lease can end", () => {
	const settled = (p: Promise<void>) =>
		Promise.race([p.then(() => "ended" as const), Bun.sleep(200).then(() => "open")]);

	test("every op asks whether the lease is held; once it is not, the op is refused and the channel ends", async () => {
		let held = true;
		let asked = 0;
		const r = rig({
			held: () => {
				asked += 1;
				return held;
			},
		});
		expect((await r.request("snapshot", [])).result.success).toBe(true);
		expect((await r.request("ping", [])).result.success).toBe(true);
		expect(asked).toBe(2);
		held = false;
		const calls = r.driver.calls.length;
		const typed = await r.request("typeText", ["from the last holder"]);
		expect(typed.result.success).toBe(false);
		expect(typed.result.error?.code).toBe("E_BAD_REQUEST");
		expect(typed.result.error).toMatchObject({ retryable: false, detail: { reason: "lease_lost" } });
		expect(r.driver.calls.length).toBe(calls);
		expect(await settled(r.finished)).toBe("ended");
	});

	test("an op that arrived while the lease was held does not run once it is gone", async () => {
		let held = true;
		const r = rig({ held: () => held });
		const first = r.request("snapshot", []);
		void r.request("typeText", ["queued"]);
		held = false;
		expect((await first).result.error).toMatchObject({ detail: { reason: "lease_lost" } });
		expect(await settled(r.finished)).toBe("ended");
		expect(r.driver.calls.some((c) => c.method === "snapshot" || c.method === "typeText")).toBe(false);
	});

	test("stream and log ops are refused the same way", async () => {
		for (const op of ["stream.start", "stream.keyframe", "nativeLog.window"]) {
			const r = rig({ held: () => false });
			const reply = await r.request(op, [{}]);
			expect(reply.result.error).toMatchObject({ detail: { reason: "lease_lost" } });
			expect(r.streamStarts).toEqual([]);
			expect(await settled(r.finished)).toBe("ended");
		}
	});

	test("shutdown is still answered, so a client can always close", async () => {
		const r = rig({ held: () => false });
		expect((await r.request("shutdown", [])).result.success).toBe(true);
	});
});

describe("app ids of served app ops", () => {
	const TAKES_ID = [
		"app.launch",
		"app.terminate",
		"app.uninstall",
		"app.isInstalled",
		"app.isRunning",
		"app.clearData",
	];

	test("an app id that does not have the platform's shape is refused before the driver sees it", async () => {
		const r = rig();
		for (const op of TAKES_ID) {
			for (const bad of ["com.example.app; rm -rf ~", "--user 0 com.example.app", "../../etc", "a b", "", 7, null]) {
				const calls = r.driver.calls.length;
				const reply = await r.request(op, [bad]);
				expectRefused(reply);
				expect(reply.result.error?.message).toContain("app id");
				expect(r.driver.calls.length).toBe(calls);
			}
		}
	});

	test("a well-formed id passes, and app.openUrl's URL is not read as one", async () => {
		const r = rig();
		for (const op of TAKES_ID) expect((await r.request(op, ["com.example.my-app"])).result.success).toBe(true);
		expect((await r.request("app.openUrl", ["example://path?x=1 2"])).result.success).toBe(true);
	});

	test("the shape is the served device's platform's", () => {
		const roots = { uploads: "/nowhere/uploads", staging: "/nowhere/staging" };
		expect(checkArgs("app.launch", ["com.example.my-app"], roots, "ios").success).toBe(true);
		expect(checkArgs("app.launch", ["com.example.my-app"], roots, "android").success).toBe(false);
		expect(checkArgs("app.launch", ["com.example.my_app"], roots, "android").success).toBe(true);
		expect(checkArgs("app.launch", ["single"], roots, "android").success).toBe(false);
	});
});
