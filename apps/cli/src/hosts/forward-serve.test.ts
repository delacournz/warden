import { afterEach, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { HOST_OWNER_ENV } from "@delacour/warden-core/hosts/registry";
import { claimPorts } from "@delacour/warden-core/ports";
import type { Owner } from "@delacour/warden-core/types";
import { type TestContext, testContext } from "../testing";
import { type ForwardServeDeps, serveForward } from "./forward-serve";
import { createPortMux } from "./port-mux";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const ME: Owner = { kind: "host", machineId: "m1", user: "me" };

async function freePort(): Promise<number> {
	for (let port = 8091; port <= 8122; port++) {
		const free = await new Promise<boolean>((resolve) => {
			const s = createServer();
			s.once("error", () => resolve(false));
			s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
		});
		if (free) return port;
	}
	throw new Error("no free port");
}

async function host(o: { port?: number; owner?: Owner } = {}) {
	const ctx = testContext([]);
	ctx.env[HOST_OWNER_ENV] = JSON.stringify({ machineId: "m1", user: "me" });
	ctxs.push(ctx);
	const r = await claimPorts(
		ctx.db,
		{ owner: o.owner ?? ME, from: o.port ?? (await freePort()), span: 1, count: 1, ttlMs: 90_000 },
		{ now: ctx.now, pidAlive: () => true, isPortFree: async () => true }
	);
	const lease = r.success ? r.data[0] : undefined;
	if (lease?.resource.kind !== "port") throw new Error("no port");
	return { ctx, leaseId: lease.id, port: lease.resource.port };
}

/** The laptop's end of the pipe, with no Metro behind it. */
function laptop() {
	let input: ReadableStreamDefaultController<Uint8Array> | undefined;
	const stdin = new ReadableStream<Uint8Array>({
		start: (c) => {
			input = c;
		},
	});
	const said: unknown[] = [];
	const mux = createPortMux({
		send: (f) => input?.enqueue(f),
		onBroken: () => {},
		onMessage: (m) => void said.push(m),
	});
	const deps: ForwardServeDeps = { stdin, write: (f) => mux.feed(f), onSignal: () => () => {} };
	return { said, mux, deps, hangUp: () => input?.close(), garbage: () => input?.enqueue(new Uint8Array(64).fill(255)) };
}

const until = async (done: () => boolean) => {
	for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(5);
	expect(done()).toBe(true);
};

const listening = (port: number) =>
	fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(300) }).then(
		() => true,
		(e: unknown) => e instanceof Error && e.name === "TimeoutError"
	);

describe("serveForward", () => {
	test("listens, says ready once Metro answers, beats the lease; a hangup frees the port and the lease", async () => {
		const h = await host();
		const l = laptop();
		let probes = 0;
		const done = serveForward(h.ctx, h, { ...l.deps, probe: async () => ++probes >= 2 });
		await until(() => l.said.length === 1);
		expect(l.said).toEqual([{ t: "ready", v: 1, port: h.port }]);
		expect(h.ctx.stdout).toEqual([]);
		l.hangUp();
		expect(await done).toBe(0);
		expect(h.ctx.db.getLease(h.leaseId)).toBeUndefined();
		expect(await listening(h.port)).toBe(false);
	});

	test("SIGTERM (the relay lost the laptop) cleans up the same way", async () => {
		const h = await host();
		const l = laptop();
		let term = () => {};
		const onSignal = (fn: () => void) => {
			term = fn;
			return () => {};
		};
		const done = serveForward(h.ctx, h, { ...l.deps, onSignal, probe: async () => true });
		await until(() => l.said.length === 1);
		term();
		expect(await done).toBe(0);
		expect(h.ctx.db.getLease(h.leaseId)).toBeUndefined();
	});

	test("refused: another owner's lease, another port, a port outside the range. Nothing listens", async () => {
		const mine = await host();
		const theirs = await host({ owner: { kind: "host", machineId: "m2", user: "you" } });
		const bare = await host({ port: 8081 });
		for (const [h, target, why] of [
			[theirs, theirs, "is not your port lease"],
			[mine, { ...mine, port: mine.port === 8100 ? 8101 : 8100 }, "does not hold port"],
			[bare, bare, "8091"],
		] as const) {
			const l = laptop();
			expect(await serveForward(h.ctx, target, { ...l.deps, probe: async () => true })).toBe(1);
			expect(JSON.stringify(l.said)).toContain(why);
			expect(l.said).toHaveLength(1);
			expect(h.ctx.db.getLease(h.leaseId)).toBeDefined();
		}
	});

	test("the port is taken by another program there: says so, releases the lease", async () => {
		const h = await host();
		const other = Bun.serve({ port: h.port, hostname: "127.0.0.1", fetch: () => new Response("x") });
		const l = laptop();
		expect(await serveForward(h.ctx, h, { ...l.deps, probe: async () => true })).toBe(1);
		await other.stop(true);
		expect(l.said).toEqual([{ t: "failed", message: expect.stringContaining(`port ${h.port}`) }]);
		expect(h.ctx.db.getLease(h.leaseId)).toBeUndefined();
	});

	test("Metro never answers, or the laptop sends junk: exit 1, all released", async () => {
		const silent = await host();
		const l = laptop();
		const noMetro = { ...l.deps, probe: async () => false, readyTimeoutMs: 0 };
		expect(await serveForward(silent.ctx, silent, noMetro)).toBe(1);
		expect(JSON.stringify(l.said)).toContain("no Metro");
		expect(silent.ctx.db.getLease(silent.leaseId)).toBeUndefined();

		const h = await host();
		const bad = laptop();
		const done = serveForward(h.ctx, h, { ...bad.deps, probe: async () => true });
		await until(() => bad.said.length === 1);
		bad.garbage();
		expect(await done).toBe(1);
		expect(h.ctx.db.getLease(h.leaseId)).toBeUndefined();
	});

	test("a laptop that goes quiet without hanging up is given up; its pings keep it", async () => {
		const h = await host();
		const l = laptop();
		const done = serveForward(h.ctx, h, { ...l.deps, probe: async () => true, pingMs: 20 });
		const pings = setInterval(() => l.mux.say({ t: "ping" }), 10);
		await Bun.sleep(300);
		expect(h.ctx.db.getLease(h.leaseId)).toBeDefined();
		clearInterval(pings);
		expect(await done).toBe(1);
		expect(h.ctx.db.getLease(h.leaseId)).toBeUndefined();
	});
});
