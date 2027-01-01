import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";
import { createPortMux, MUX_LIMITS, muxFrame, type PortMux } from "./port-mux";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0).reverse()) c();
});

async function listen(onSocket: (s: Socket) => void): Promise<number> {
	const server: Server = createServer({ allowHalfOpen: true }, (s) => {
		s.on("error", () => {});
		onSocket(s);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	cleanups.push(() => server.close());
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("no port");
	return address.port;
}

/** Two ends joined in memory, frames cut into `cut`-byte pieces: a pipe keeps no frame boundaries. */
async function pair(serve: (s: Socket) => void, cut = 10_000) {
	const metro = await listen(serve);
	const broken: string[] = [];
	let far: PortMux | undefined;
	let near: PortMux | undefined;
	const pipe = (to: () => PortMux | undefined) => (frame: Uint8Array) => {
		for (let at = 0; at < frame.length; at += cut) {
			const piece = frame.slice(at, at + cut);
			queueMicrotask(() => to()?.feed(piece));
		}
	};
	const onBroken = (why: string) => void broken.push(why);
	far = createPortMux({ send: pipe(() => near), onBroken });
	near = createPortMux({
		send: pipe(() => far),
		onBroken,
		dial: () => connect({ host: "127.0.0.1", port: metro, allowHalfOpen: true }),
	});
	const { accept } = far;
	const port = await listen(accept);
	cleanups.push(() => {
		far?.stop();
		near?.stop();
	});
	return { port, far, near, broken, url: `http://127.0.0.1:${port}` };
}

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** One request on its own connection: the whole answer, read to the end. */
function ask(port: number, text: string): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		const s = connect({ host: "127.0.0.1", port, allowHalfOpen: true }, () => s.end(text));
		s.on("data", (c) => void chunks.push(c));
		s.on("end", () => resolve(Buffer.concat(chunks)));
		s.on("error", reject);
	});
}

describe("port mux", () => {
	test("bodies far over one window arrive whole, both ways, side by side", async () => {
		const seen: string[] = [];
		const body = randomBytes(MUX_LIMITS.window * 5 + 13);
		const p = await pair((s) => {
			const got: Buffer[] = [];
			s.on("data", (c) => void got.push(c));
			s.on("end", () => {
				seen.push(sha(Buffer.concat(got)));
				s.end(body);
			});
		});
		const up = randomBytes(MUX_LIMITS.window * 3 + 7);
		const send = () =>
			new Promise<string>((resolve, reject) => {
				const got: Buffer[] = [];
				const s = connect({ host: "127.0.0.1", port: p.port, allowHalfOpen: true }, () => s.end(up));
				s.on("data", (c) => void got.push(c));
				s.on("end", () => resolve(sha(Buffer.concat(got))));
				s.on("error", reject);
			});
		expect(await Promise.all([send(), send(), send()])).toEqual([sha(body), sha(body), sha(body)]);
		expect(seen).toEqual([sha(up), sha(up), sha(up)]);
		expect(p.broken).toEqual([]);
	});

	test("a connection nobody reads holds at most one window and does not stop the others", async () => {
		let sent = 0;
		const p = await pair((s) => {
			s.once("data", (c) => {
				if (c.toString() !== "flood") return void s.end("quick");
				const more = () => {
					while (sent < MUX_LIMITS.window * 40) {
						sent += 65_536;
						if (!s.write(Buffer.alloc(65_536))) return void s.once("drain", more);
					}
				};
				more();
			});
		});
		const stuck = connect({ host: "127.0.0.1", port: p.port }, () => stuck.write("flood"));
		stuck.pause();
		cleanups.push(() => stuck.destroy());
		await Bun.sleep(150);
		expect((await ask(p.port, "hi")).toString()).toBe("quick");
		// the window, plus what the kernel's own socket buffers took
		expect(sent).toBeLessThan(MUX_LIMITS.window * 20);
	});

	test("a WebSocket stays open and answers while a download runs beside it", async () => {
		const metro = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response(new Uint8Array(3_000_000))),
			websocket: { message: (ws, m) => void ws.send(`echo ${m}`) },
		});
		cleanups.push(() => void metro.stop(true));
		const p = await pair((s) => {
			const up = connect({ host: "127.0.0.1", port: metro.port ?? 0 });
			s.pipe(up).pipe(s);
		});
		const ws = new WebSocket(`ws://127.0.0.1:${p.port}/hot`);
		const heard: string[] = [];
		ws.onmessage = (e) => void heard.push(String(e.data));
		await new Promise((r) => {
			ws.onopen = r;
		});
		const download = fetch(p.url).then((r) => r.arrayBuffer());
		ws.send("one");
		expect((await download).byteLength).toBe(3_000_000);
		ws.send("two");
		for (let i = 0; i < 100 && heard.length < 2; i++) await Bun.sleep(5);
		expect(heard).toEqual(["echo one", "echo two"]);
		ws.close();
	});

	test("a connection cut mid-transfer is cut at the far end too, and only that one", async () => {
		let closed = 0;
		const p = await pair((s) => {
			s.on("close", () => closed++);
			s.once("data", (c) => (c.toString() === "hold" ? s.write("held") : s.end("fine")));
		});
		const cut = connect({ host: "127.0.0.1", port: p.port }, () => cut.write("hold"));
		await new Promise((r) => cut.once("data", r));
		cut.resetAndDestroy();
		for (let i = 0; i < 100 && closed === 0; i++) await Bun.sleep(5);
		expect(closed).toBe(1);
		expect((await ask(p.port, "x")).toString()).toBe("fine");
		expect(p.broken).toEqual([]);
	});

	test("nothing listens behind the dialling end: the caller's connection is closed, the mux stays up", async () => {
		let near: PortMux | undefined;
		const far = createPortMux({ send: (f) => near?.feed(f), onBroken: () => {} });
		near = createPortMux({
			send: (f) => far.feed(f),
			onBroken: () => {},
			dial: () => connect({ host: "127.0.0.1", port: 1 }),
		});
		const port = await listen(far.accept);
		const s = connect({ host: "127.0.0.1", port });
		s.on("error", () => {});
		await new Promise((r) => s.once("close", r));
		expect(far.size()).toBe(0);
		expect(near.size()).toBe(0);
	});

	test("stop closes every connection", async () => {
		const p = await pair((s) => void s.write("hello"));
		const s = connect({ host: "127.0.0.1", port: p.port });
		s.on("error", () => {});
		await new Promise((r) => s.once("data", r));
		p.far.stop();
		await new Promise((r) => s.once("close", r));
		expect(p.far.size()).toBe(0);
	});

	describe("the other end is not trusted", () => {
		const open = (id: number) => muxFrame("open", id);
		function dialler() {
			const broken: string[] = [];
			const out: Uint8Array[] = [];
			let dials = 0;
			const mux = createPortMux({
				send: (f) => void out.push(f),
				onBroken: (why) => void broken.push(why),
				dial: () => {
					dials++;
					return connect({ host: "127.0.0.1", port: 1 }).on("error", () => {});
				},
			});
			cleanups.push(() => mux.stop());
			return { mux, broken, out, dials: () => dials };
		}

		test("a frame over the size limit, an unknown type, a connection opened twice: broken, once", () => {
			const huge = muxFrame("data", 1);
			new DataView(huge.buffer).setUint32(5, MUX_LIMITS.payload + 1);
			const odd = muxFrame("data", 1);
			odd[0] = 250;
			for (const frames of [[huge], [odd], [open(1), open(1)]]) {
				const d = dialler();
				for (const f of [...frames, ...frames]) d.mux.feed(f);
				expect(d.broken).toHaveLength(1);
			}
		});

		test("the accepting end never dials: an open from the other side breaks it", () => {
			const broken: string[] = [];
			const mux = createPortMux({ send: () => {}, onBroken: (why) => void broken.push(why) });
			mux.feed(open(1));
			expect(broken).toHaveLength(1);
		});

		test("connections over the limit are refused, not dialled", () => {
			const d = dialler();
			for (let id = 1; id <= MUX_LIMITS.connections + 3; id++) d.mux.feed(open(id));
			expect(d.dials()).toBe(MUX_LIMITS.connections);
			expect(d.out.filter((f) => f[0] === muxFrame("reset", 0)[0])).toHaveLength(3);
			expect(d.broken).toEqual([]);
		});

		test("more data than the window it was given breaks it; frames for a closed connection are ignored", () => {
			const d = dialler();
			d.mux.feed(muxFrame("data", 77, new Uint8Array(10)));
			expect(d.broken).toEqual([]);
			d.mux.feed(open(1));
			const piece = new Uint8Array(MUX_LIMITS.payload);
			for (let n = 0; n <= MUX_LIMITS.window; n += piece.length) d.mux.feed(muxFrame("data", 1, piece));
			expect(d.broken).toHaveLength(1);
		});
	});

	test("messages reach the other end whole, in order, beside the connections", () => {
		const got: unknown[] = [];
		const b = createPortMux({ send: () => {}, onBroken: () => {}, onMessage: (m) => void got.push(m) });
		const a = createPortMux({ send: (f) => b.feed(f), onBroken: () => {} });
		a.say({ t: "ready", v: 1, port: 8091 });
		a.say({ t: "ping" });
		expect(got).toEqual([{ t: "ready", v: 1, port: 8091 }, { t: "ping" }]);
	});
});
