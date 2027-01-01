import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { type HostRecord, putHost } from "@delacour/warden-core/hosts/registry";
import { openStore } from "@delacour/warden-core/store";
import { type TestContext, testContext } from "../testing";
import { checkForward, type ForwardProc, type ForwardSpawn, openForward, spawnForward } from "./forward";
import { createPortMux } from "./port-mux";
import { startFakeRelay } from "./relay.testing";
import { openTunnel } from "./tunnel";
import { serveUplink } from "./uplink";

const CLI = join(import.meta.dir, "..", "cli.ts");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const MINI: HostRecord = {
	name: "mini",
	ssh: { hostname: "relay" },
	relay: { apiUrl: "http://a", hostId: "h1" },
	version: "0.21.0",
	addedAt: 1,
};

function scratch(): TestContext {
	const ctx = testContext([]);
	cleanups.push(() => ctx.cleanup());
	return ctx;
}

const sha = (data: ArrayBuffer | Uint8Array) => createHash("sha256").update(new Uint8Array(data)).digest("hex");

/** A host end in memory: `said` by the test, never a real process. */
function fakeHost(stderr = "") {
	let out: ReadableStreamDefaultController<Uint8Array> | undefined;
	let exit: (code: number) => void = () => {};
	const exited = new Promise<number>((r) => {
		exit = r;
	});
	const state = { ended: false, killed: false };
	const mux = createPortMux({ send: (f) => out?.enqueue(f), onBroken: () => {} });
	const spawn: ForwardSpawn = (): ForwardProc => ({
		output: new ReadableStream({
			start: (c) => {
				out = c;
			},
		}),
		stderr: Promise.resolve(stderr),
		exited,
		write: () => {},
		end: () => {
			state.ended = true;
			exit(0);
		},
		kill: () => {
			state.killed = true;
			exit(143);
		},
	});
	return { spawn, mux, exit, state, raw: (b: Uint8Array) => out?.enqueue(b) };
}

const TARGET = { remotePort: 8091, localPort: 8081, leaseId: "P1" };

describe("openForward", () => {
	test("up once the host says ready; close hangs up", async () => {
		const h = fakeHost();
		const opening = openForward(scratch(), MINI, TARGET, { spawn: h.spawn });
		h.mux.say({ t: "ready", v: 1, port: 8091 });
		const r = await opening;
		if (!r.success) throw new Error(r.error);
		await r.data.close();
		expect(h.state).toEqual({ ended: true, killed: false });
	});

	test("every way it cannot come up is an error naming the host", async () => {
		const open = async (act: (h: ReturnType<typeof fakeHost>) => void, stderr = "", readyTimeoutMs = 2_000) => {
			const h = fakeHost(stderr);
			const opening = openForward(scratch(), MINI, TARGET, { spawn: h.spawn, readyTimeoutMs });
			act(h);
			const r = await opening;
			return r.success ? "opened" : r.error;
		};
		expect(await open((h) => h.mux.say({ t: "failed", message: "P1 is not your port lease" }))).toBe(
			"mini: P1 is not your port lease"
		);
		expect(await open((h) => h.mux.say({ t: "ready", v: 2 }))).toContain("too old");
		expect(await open((h) => h.exit(2), "refused: `__host-forward` is not allowed over warden host")).toContain(
			"too old"
		);
		expect(await open((h) => h.exit(2), "refused: this runner has no free channel now, try again shortly")).toBe(
			"mini: refused: this runner has no free channel now, try again shortly"
		);
		expect(await open((h) => h.exit(255), "relay[session]: your session has expired: run warden login")).toContain(
			"your session has expired"
		);
		expect(await open((h) => h.raw(new Uint8Array(20).fill(255)))).toContain("mini: the forward broke");
		expect(await open(() => {}, "", 20)).toContain("did not come up in time");
	});

	test("a host that stops answering ends the tunnel", async () => {
		const h = fakeHost();
		const opening = openForward(scratch(), MINI, TARGET, { spawn: h.spawn, pingMs: 10 });
		h.mux.say({ t: "ready", v: 1, port: 8091 });
		const r = await opening;
		if (!r.success) throw new Error(r.error);
		expect(await r.data.exited).toBe(143);
	});
});

describe("checkForward", () => {
	const check = async (exitCode: number, stdout: string, stderr = "") => {
		const ctx = testContext([], { exec: async () => ({ exitCode, stdout, stderr }) });
		cleanups.push(() => ctx.cleanup());
		const r = await checkForward(ctx, MINI);
		return r.success ? "ok" : r.error;
	};
	test("the version there decides; the relay's own failure is not blamed on it", async () => {
		expect(await check(0, '{"ok":true,"v":1}\n')).toBe("ok");
		expect(await check(0, '{"ok":true,"v":9}\n')).toContain("too old");
		expect(await check(2, "", "refused: `__host-forward` is not allowed over warden host (allowed: claim)")).toContain(
			"mini: its warden (0.21.0) is too old"
		);
		expect(await check(255, "", "relay[offline]: gone")).not.toContain("too old");
	});

	test("a runner that is busy or updating says so: it is not too old", async () => {
		const updating = "this runner is updating warden, try again in a minute";
		expect(await check(2, "", updating)).toContain(updating);
		expect(await check(2, "", updating)).not.toContain("too old");
	});
});

describe("Metro through a relay (fake relay, real uplink, __relay-dial, __host-serve and __host-forward)", () => {
	async function rig() {
		const relay = startFakeRelay({ hostToken: "host-token", userToken: "user-token" });
		const host = scratch();
		const laptop = scratch();
		const stop = new AbortController();
		const uplink = serveUplink({
			relayUrl: relay.relayUrl,
			hostToken: "host-token",
			organizationId: "org-1",
			hello: { version: "0.0.0-test", os: "darwin", arch: "arm64" },
			env: {
				PATH: process.env.PATH,
				HOME: host.cwd,
				WARDEN_HOME: host.cwd,
				WARDEN_BACKGROUND: "0",
				WARDEN_TELEMETRY_DISABLED: "1",
			},
			self: [process.execPath, CLI],
			signal: stop.signal,
		});
		cleanups.push(async () => {
			stop.abort();
			await uplink;
			relay.stop();
		});
		for (let i = 0; !relay.hostFrames.some((f) => f.t === "hello"); i++) {
			if (i === 200) throw new Error("uplink never came up");
			await Bun.sleep(10);
		}
		const env = { ...laptop.env, PATH: process.env.PATH, WARDEN_TOKEN: "user-token", WARDEN_TELEMETRY_DISABLED: "1" };
		const record: HostRecord = {
			...MINI,
			relay: { apiUrl: relay.url, hostId: relay.hostId, relayUrl: relay.relayUrl },
		};
		putHost(laptop.db, record);
		// under `bun test` "this warden" is the test file: name the CLI
		const viaCli = (argv: readonly string[]) => argv.map((word) => (word === Bun.main ? CLI : word));
		laptop.exec = async (cmd) => {
			const proc = Bun.spawn(viaCli(cmd), { env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { stdout, stderr, exitCode };
		};
		const spawn: ForwardSpawn = (argv) => spawnForward(viaCli(argv), env);
		const leases = () => {
			const store = openStore(join(host.cwd, "warden.db"));
			const held = store.listLeases().length;
			store.close();
			return held;
		};
		return { relay, laptop, record, spawn, leases };
	}

	test("a 12 MB bundle arrives whole beside an open hot-reload socket; closing frees the port there", async () => {
		const bundle = randomBytes(12 * 1024 * 1024);
		const sockets: { send: (m: string) => unknown }[] = [];
		const metro = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (req, srv) => {
				const { pathname } = new URL(req.url);
				if (pathname === "/status") return new Response("packager-status:running");
				if (pathname === "/hot") return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
				return new Response(bundle);
			},
			websocket: { open: (ws) => void sockets.push(ws), message: () => {} },
		});
		cleanups.push(() => metro.stop(true));
		const r = await rig();
		expect(await checkForward(r.laptop, r.record)).toEqual({ success: true, data: undefined });
		const t = await openTunnel(r.laptop, "mini", metro.port ?? 0, { forward: { spawn: r.spawn } });
		if (!t.success) throw new Error(t.error);
		expect(t.data.remotePort).toBeGreaterThanOrEqual(8091);
		expect(r.leases()).toBe(1);

		const base = `127.0.0.1:${t.data.remotePort}`;
		const heard: string[] = [];
		const hot = new WebSocket(`ws://${base}/hot`);
		hot.onmessage = (e) => void heard.push(String(e.data));
		await new Promise((resolve) => {
			hot.onopen = resolve;
		});
		const [one, two] = await Promise.all(
			[1, 2].map((n) => fetch(`http://${base}/index.bundle?${n}`).then((res) => res.arrayBuffer()))
		);
		expect([sha(one ?? new Uint8Array()), sha(two ?? new Uint8Array())]).toEqual([sha(bundle), sha(bundle)]);
		for (const s of sockets) s.send("update-start");
		for (let i = 0; i < 200 && heard.length === 0; i++) await Bun.sleep(5);
		expect(heard).toEqual(["update-start"]);
		expect(r.relay.brokenSockets).toEqual([]);

		await t.data.close();
		await t.data.exited;
		for (let i = 0; i < 200 && r.leases() > 0; i++) await Bun.sleep(10);
		expect(r.leases()).toBe(0);
		expect(await fetch(`http://${base}/status`).catch(() => "closed")).toBe("closed");
	}, 30_000);

	test("no Metro here: the host says so and its port is released", async () => {
		const gone = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") });
		const port = gone.port ?? 0;
		await gone.stop(true);
		const r = await rig();
		const t = await openTunnel(r.laptop, "mini", port, { forward: { spawn: r.spawn } });
		expect(!t.success && t.error).toContain("no Metro on 127.0.0.1:");
		expect(r.leases()).toBe(0);
	}, 40_000);
});
