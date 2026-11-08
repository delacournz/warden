import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { ensureWardenCa, type WardenCaPaths } from "./ca";
import { type HostRemap, resolverFor, terminatorFor } from "./hosts";
import { type ProxyEvent, type RunningProxy, startProxy } from "./proxy";

let home: string;
let ca: WardenCaPaths;
let upstream: ReturnType<typeof Bun.serve>;
let proxy: RunningProxy | undefined;
let seen: { host: string | null; method: string; url: string; body: string }[];
const extra: Server[] = [];

beforeEach(async () => {
	home = mkdtempSync(join(tmpdir(), "warden-tls-"));
	ca = await ensureWardenCa({ home });
	seen = [];
	upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const { pathname, search } = new URL(req.url);
			const body = await req.text();
			seen.push({ host: req.headers.get("host"), method: req.method, url: pathname + search, body });
			if (pathname === "/stream") {
				return new Response(
					new ReadableStream({
						async start(controller) {
							for (const part of ["one-", "two-", "three"]) {
								controller.enqueue(new TextEncoder().encode(part));
								await Bun.sleep(20);
							}
							controller.close();
						},
					})
				);
			}
			if (pathname === "/echo") return new Response(`got:${body}`, { headers: { "x-up": "yes" } });
			return new Response("hello-tls");
		},
	});
});

afterEach(async () => {
	await proxy?.close();
	proxy = undefined;
	upstream.stop(true);
	for (const server of extra.splice(0)) server.close();
	rmSync(home, { recursive: true, force: true });
});

const hosts = (): HostRemap => ({ "api.example.com": { host: "127.0.0.1", port: upstream.port ?? 0 } });

async function start(map: HostRemap, events: ProxyEvent[] = []): Promise<RunningProxy> {
	proxy = await startProxy({
		resolve: resolverFor(map),
		tls: { ca, terminate: terminatorFor(map) },
		onEvent: (e) => void events.push(e),
	});
	return proxy;
}

type Tunnel = { write(text: string): void; read(until: RegExp, ms?: number): Promise<string>; close(): void };

/** CONNECT through the proxy, then a TLS handshake that trusts only the warden CA (`servername` is the SNI). */
async function tlsTunnel(running: RunningProxy, authority: string, servername: string): Promise<Tunnel> {
	const raw = connect({ host: "127.0.0.1", port: running.handle.port });
	raw.on("error", () => {});
	await new Promise<void>((resolve) => raw.once("connect", () => resolve()));
	raw.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
	await new Promise<void>((resolve, reject) => {
		let head = "";
		const onData = (c: Buffer) => {
			head += c.toString("latin1");
			if (!head.includes("\r\n\r\n")) return;
			raw.off("data", onData);
			head.startsWith("HTTP/1.1 200") ? resolve() : reject(new Error(head));
		};
		raw.on("data", onData);
	});
	const secure = tlsConnect({ socket: raw, servername, ca: readFileSync(ca.certPath, "utf8") });
	secure.on("error", () => {});
	await new Promise<void>((resolve, reject) => {
		secure.once("secureConnect", () => resolve());
		secure.once("error", reject);
	});
	let buf = "";
	const waiters: (() => void)[] = [];
	secure.on("data", (c: Buffer) => {
		buf += c.toString("latin1");
		for (const w of waiters.splice(0)) w();
	});
	return {
		write: (text) => void secure.write(text),
		async read(until, ms = 3000) {
			const deadline = Date.now() + ms;
			while (!until.test(buf) && Date.now() < deadline)
				await new Promise<void>((resolve) => {
					waiters.push(resolve);
					setTimeout(resolve, 25);
				});
			return buf;
		},
		close: () => void secure.destroy(),
	};
}

const get = (host: string, path: string, extraHeaders = "") =>
	`GET ${path} HTTP/1.1\r\nHost: ${host}\r\n${extraHeaders}\r\n`;

describe("TLS termination", () => {
	test("a client trusting the warden CA gets the plain-HTTP fake's answer over TLS", async () => {
		const p = await start(hosts());
		const t = await tlsTunnel(p, "api.example.com:443", "api.example.com");
		t.write(get("api.example.com", "/hello?x=1", "Connection: close\r\n"));
		const out = await t.read(/hello-tls/);
		expect(out).toStartWith("HTTP/1.1 200");
		expect(out).toContain("hello-tls");
		expect(seen[0]).toMatchObject({ host: "api.example.com", method: "GET", url: "/hello?x=1" });
		t.close();
	});

	test("the leaf is for the CONNECT host: a client expecting another name refuses it", async () => {
		const p = await start(hosts());
		await expect(tlsTunnel(p, "api.example.com:443", "wrong.example.net")).rejects.toThrow();
	});

	test("keep-alive: two requests on one tunnel", async () => {
		const p = await start(hosts());
		const t = await tlsTunnel(p, "api.example.com:443", "api.example.com");
		t.write(get("api.example.com", "/one"));
		await t.read(/hello-tls/);
		t.write(get("api.example.com", "/two", "Connection: close\r\n"));
		await t.read(/hello-tls[\s\S]*hello-tls/);
		expect(seen.map((s) => s.url)).toEqual(["/one", "/two"]);
		t.close();
	});

	test("a request body is forwarded with its method, and upstream headers come back", async () => {
		const p = await start(hosts());
		const t = await tlsTunnel(p, "api.example.com:443", "api.example.com");
		t.write(
			"POST /echo HTTP/1.1\r\nHost: api.example.com\r\nContent-Length: 5\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nhello"
		);
		const out = await t.read(/got:hello/);
		expect(out.toLowerCase()).toContain("x-up: yes");
		expect(seen[0]).toMatchObject({ method: "POST", url: "/echo", body: "hello" });
		t.close();
	});

	test("a chunked request body reaches the upstream whole", async () => {
		const p = await start(hosts());
		const t = await tlsTunnel(p, "api.example.com:443", "api.example.com");
		t.write(
			"POST /echo HTTP/1.1\r\nHost: api.example.com\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n"
		);
		await t.read(/got:abcde/);
		expect(seen[0]?.body).toBe("abcde");
		t.close();
	});

	test("a streamed (chunked) response arrives complete", async () => {
		const p = await start(hosts());
		const t = await tlsTunnel(p, "api.example.com:443", "api.example.com");
		t.write(get("api.example.com", "/stream", "Connection: close\r\n"));
		const out = await t.read(/0\r\n\r\n$/, 4000);
		expect(out).toContain("one-");
		expect(out).toContain("three");
		t.close();
	});

	test("a status fault on a terminated host answers a real status over TLS, and other hosts still pass", async () => {
		const p = await start(hosts());
		p.setConditions({ faults: [{ match: "api.example.com", action: { kind: "status", code: 503 } }] });
		const t = await tlsTunnel(p, "api.example.com:443", "api.example.com");
		t.write(get("api.example.com", "/hello", "Connection: close\r\n"));
		const out = await t.read(/503/);
		expect(out).toStartWith("HTTP/1.1 503");
		expect(seen).toEqual([]);
		t.close();
	});

	test("a remapped request is reported with host, method, path, status and duration, never headers or bodies", async () => {
		const events: ProxyEvent[] = [];
		const p = await start(hosts(), events);
		const t = await tlsTunnel(p, "api.example.com:443", "api.example.com");
		t.write(
			"POST /echo?q=1 HTTP/1.1\r\nHost: api.example.com\r\nAuthorization: Bearer secret\r\nContent-Length: 6\r\nConnection: close\r\n\r\ntopsec"
		);
		await t.read(/got:topsec/);
		t.close();
		await Bun.sleep(50);
		const reported = events.filter((e) => e.kind === "request");
		expect(reported).toHaveLength(1);
		expect(reported[0]).toMatchObject({
			kind: "request",
			host: "api.example.com",
			method: "POST",
			path: "/echo",
			status: 200,
		});
		expect(JSON.stringify(reported[0])).not.toContain("q=1");
		const json = JSON.stringify(reported[0]);
		expect(json).not.toContain("secret");
		expect(json).not.toContain("topsec");
		expect(typeof (reported[0] as { ms: number }).ms).toBe("number");
	});

	test("an unlisted host stays a byte tunnel: no certificate is minted for it", async () => {
		const echo = createServer((s) => s.pipe(s));
		extra.push(echo);
		await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
		const echoPort = (echo.address() as { port: number }).port;
		proxy = await startProxy({
			resolve: (host, port) => (host === "other.example.net" ? { host: "127.0.0.1", port: echoPort } : { host, port }),
			tls: { ca, terminate: terminatorFor(hosts()) },
		});
		const out = await new Promise<string>((resolve) => {
			const s = connect({ host: "127.0.0.1", port: proxy?.handle.port ?? 0 });
			let got = "";
			s.on("data", (c) => {
				got += c.toString();
				if (got.includes("raw-bytes")) {
					s.destroy();
					resolve(got);
				}
			});
			s.on("connect", () => {
				s.write("CONNECT other.example.net:443 HTTP/1.1\r\nHost: other.example.net:443\r\n\r\n");
				setTimeout(() => s.write("raw-bytes"), 50);
			});
		});
		expect(out).toContain("raw-bytes");
	});

	test("tls: passthrough keeps a remapped 443 host as a byte tunnel", async () => {
		const map: HostRemap = { "api.example.com": { host: "127.0.0.1", port: upstream.port ?? 0, tls: "passthrough" } };
		expect(terminatorFor(map)("api.example.com", 443)).toBe(false);
	});

	test("a Bun fetch through the proxy trusts the warden CA and reaches the fake", async () => {
		const p = await start(hosts());
		const res = await fetch("https://api.example.com/hello", {
			proxy: `http://127.0.0.1:${p.handle.port}`,
			tls: { ca: readFileSync(ca.certPath, "utf8") },
		});
		expect(await res.text()).toBe("hello-tls");
	});
});
