import { randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { connect, createServer, type Server, type Socket } from "node:net";
import { mintLeafCert, type WardenCaPaths } from "./ca";
import { type ConditionsUpdate, type ProxyHandle, type ProxyStats, type ProxyStatus, serveControl } from "./control";
import { decide, type Verdict } from "./decide";
import { Pipe } from "./pipe";
import { delayMs, faultFor, NO_CONDITIONS, type ProxyConditions, type Rng } from "./shaping";

const LOOPBACK = "127.0.0.1";
const MAX_HEAD = 64 * 1024;
const REASONS: Record<number, string> = {
	400: "Bad Request",
	500: "Internal Server Error",
	502: "Bad Gateway",
	503: "Service Unavailable",
	504: "Gateway Timeout",
};

/** Something notable the proxy did; `https-status-as-reset` is the CONNECT fallback for a `status` fault. */
export type ProxyEvent =
	| { kind: "fault"; host: string; action: "status" | "reset" | "delay" | "blackhole"; note?: "https-status-as-reset" }
	| { kind: "loss"; outcome: "reset" | "stall"; host: string }
	| { kind: "offline"; mode: "refuse" | "blackhole" }
	/** a request the proxy decrypted (`tls.terminate`): what was asked and how it ended. Never headers, bodies or the query string. */
	| { kind: "request"; host: string; method: string; path: string; status: number; ms: number };

export type StartProxyOptions = {
	/** listen port; 0 (default) = random */
	port?: number;
	conditions?: Partial<ProxyConditions>;
	/** drives loss and jitter; default `Math.random` */
	rng?: Rng;
	now?: () => number;
	/** map the requested origin to where to actually connect (tests point fake hosts at local servers) */
	resolve?: (host: string, port: number) => { host: string; port: number };
	onEvent?: (event: ProxyEvent) => void;
	/**
	 * TLS termination: a `CONNECT` to a host/port `terminate` accepts is answered 200 and then decrypted with a leaf
	 * certificate signed by `ca` (SAN = the CONNECT host). The decrypted HTTP/1.1 goes to the host's `resolve` target over
	 * plain HTTP with the original `Host`. Everything else stays a byte tunnel.
	 */
	tls?: { ca: WardenCaPaths; terminate: (host: string, port: number) => boolean };
	/** fixed control token (default random) */
	token?: string;
	/** called after `POST /shutdown` has closed the proxy (a detached entry exits here) */
	onShutdown?: () => void;
};

export type RunningProxy = {
	handle: ProxyHandle;
	conditions(): ProxyConditions;
	setConditions(update: ConditionsUpdate): void;
	stats(): ProxyStats;
	/** resolves once listeners and every open connection are closed */
	close(): Promise<void>;
};

type Target = { host: string; port: number };

type ParsedHead =
	| { kind: "connect"; target: Target }
	| { kind: "http"; target: Target; head: Buffer }
	| { kind: "bad"; reason: string };

function splitHostPort(authority: string, defaultPort: number): Target | undefined {
	const match = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(authority);
	if (!match) return undefined;
	const host = match[1] ?? match[2];
	if (!host) return undefined;
	return { host, port: match[3] ? Number(match[3]) : defaultPort };
}

/** Drop hop-by-hop headers and force `Connection: close`, so one request = one upstream connection. */
function rewriteHead(lines: string[], requestLine: string): Buffer {
	const kept = lines.filter((l) => !/^(proxy-connection|proxy-authorization|connection|keep-alive):/i.test(l));
	return Buffer.from(`${[requestLine, ...kept, "Connection: close"].join("\r\n")}\r\n\r\n`);
}

function parseHead(raw: string): ParsedHead {
	const [requestLine = "", ...headers] = raw.split("\r\n");
	const parts = requestLine.split(" ");
	const [method, uri, version] = parts;
	if (parts.length !== 3 || !method || !uri || !version) return { kind: "bad", reason: "malformed request line" };
	if (method === "CONNECT") {
		const target = splitHostPort(uri, 443);
		return target ? { kind: "connect", target } : { kind: "bad", reason: "bad CONNECT target" };
	}
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return { kind: "bad", reason: "not a proxy request (absolute URI expected)" };
	}
	if (url.protocol !== "http:") return { kind: "bad", reason: `unsupported scheme ${url.protocol}` };
	const target = { host: url.hostname.replace(/^\[|\]$/g, ""), port: url.port ? Number(url.port) : 80 };
	return { kind: "http", target, head: rewriteHead(headers, `${method} ${url.pathname}${url.search} ${version}`) };
}

function respond(socket: Socket, code: number, body = ""): void {
	const reason = REASONS[code] ?? "Fault";
	socket.end(
		`HTTP/1.1 ${code} ${reason}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
	);
}

function swallow(socket: Socket): void {
	socket.on("error", () => {});
}

/** Hard close that sends RST where the runtime can, plain destroy otherwise. */
function reset(socket: Socket): void {
	if (typeof socket.resetAndDestroy === "function") socket.resetAndDestroy();
	else socket.destroy();
}

const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-connection",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

/** Headers to pass on, minus the hop-by-hop ones (body framing is redone by each side). */
function forwardable(headers: IncomingHttpHeaders): Record<string, string | string[]> {
	const out: Record<string, string | string[]> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (value === undefined || HOP_BY_HOP.has(name)) continue;
		out[name] = value;
	}
	return out;
}

/** The request target without its query string: a query can carry tokens, and this goes in the evidence. */
const pathOnly = (url: string | undefined): string => (url ?? "/").split("?")[0] ?? "/";

/**
 * Start a shaping forward proxy on loopback: plain-HTTP absolute-URI requests and HTTPS `CONNECT`
 * tunnels (bytes only, no TLS interception). Conditions can change at any time via `setConditions`
 * or the control channel in `handle`; new connections and the next slice of open ones follow.
 */
export async function startProxy(options: StartProxyOptions = {}): Promise<RunningProxy> {
	const rng = options.rng ?? Math.random;
	const now = options.now ?? Date.now;
	const token = options.token ?? randomBytes(16).toString("hex");
	let conditions: ProxyConditions = { ...NO_CONDITIONS, ...options.conditions };
	const stats: ProxyStats = { connections: 0, resets: 0, stalls: 0, faulted: 0, bytesUp: 0, bytesDown: 0 };
	const open = new Set<Socket>();
	const held = new Set<Socket>();
	/** the origin host of each client socket that has sent its head, so a fault change can find its tunnels */
	const hosts = new Map<Socket, string>();
	const emit = options.onEvent ?? (() => {});

	function track(socket: Socket): void {
		open.add(socket);
		swallow(socket);
		socket.on("close", () => {
			open.delete(socket);
			held.delete(socket);
			hosts.delete(socket);
		});
	}

	function hold(socket: Socket): void {
		held.add(socket);
		stats.stalls += 1;
	}

	function tunnel(client: Socket, upstream: Socket, first: Buffer | undefined, rest: Buffer): void {
		const p = () => conditions.params;
		const up = new Pipe(client, upstream, {
			kbps: () => p().upKbps,
			delay: () => delayMs(p(), rng, 0.5),
			now,
			onBytes: (n) => {
				stats.bytesUp += n;
			},
		});
		const down = new Pipe(upstream, client, {
			kbps: () => p().downKbps,
			delay: () => delayMs(p(), rng, 0.5),
			now,
			onBytes: (n) => {
				stats.bytesDown += n;
			},
		});
		const teardown = () => {
			up.stop();
			down.stop();
			client.destroy();
			upstream.destroy();
		};
		if (first) up.push(first);
		up.push(rest);
		client.on("data", (c) => up.push(c));
		client.on("end", () => up.finish());
		client.on("close", teardown);
		upstream.on("data", (c) => down.push(c));
		upstream.on("end", () => down.finish());
		upstream.on("error", teardown);
		upstream.on("close", (hadError) => {
			if (hadError) teardown();
		});
		client.resume();
	}

	const terminators = new Map<string, Promise<{ server: HttpsServer; port: number }>>();

	/** Answer one decrypted request: a status fault answers here, anything else goes to the remapped target over HTTP. */
	function serveDecrypted(host: string, port: number, req: IncomingMessage, res: ServerResponse): void {
		const started = now();
		const method = req.method ?? "GET";
		const path = pathOnly(req.url);
		const done = (status: number) => emit({ kind: "request", host, method, path, status, ms: now() - started });
		const fault = faultFor(conditions.faults, host);
		if (fault?.action.kind === "status") {
			const { code } = fault.action;
			stats.faulted += 1;
			emit({ kind: "fault", host, action: "status" });
			req.resume();
			res.writeHead(code, { "content-length": "0", connection: "close" });
			res.end(() => done(code));
			return;
		}
		const where = options.resolve?.(host, port) ?? { host, port };
		const up = httpRequest({
			host: where.host,
			port: where.port,
			method,
			path: req.url ?? "/",
			headers: { ...forwardable(req.headers), host: req.headers.host ?? host },
			agent: false,
		});
		up.on("response", (reply) => {
			const status = reply.statusCode ?? 502;
			res.writeHead(status, forwardable(reply.headers));
			reply.pipe(res);
			res.on("close", () => done(status));
		});
		up.on("error", () => {
			if (res.headersSent) {
				res.destroy();
				return;
			}
			res.writeHead(502, { "content-length": "0", connection: "close" });
			res.end(() => done(502));
		});
		res.on("close", () => up.destroy());
		req.pipe(up);
	}

	/** The loopback TLS server that decrypts one `host:port` (certificate for `host`); started on first use. */
	function decryptorFor(host: string, port: number): Promise<{ server: HttpsServer; port: number }> {
		const key = `${host.toLowerCase()}:${port}`;
		const existing = terminators.get(key);
		if (existing) return existing;
		const tlsOptions = options.tls;
		if (!tlsOptions) throw new Error("netproxy: tls termination is not configured");
		const started = (async () => {
			const leaf = await mintLeafCert(host, tlsOptions.ca);
			const server = createHttpsServer({ cert: leaf.cert, key: leaf.key }, (req, res) =>
				serveDecrypted(host, port, req, res)
			);
			server.on("tlsClientError", () => {});
			server.on("clientError", (_error, socket) => socket.destroy());
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen({ host: LOOPBACK, port: 0 }, resolve);
			});
			const address = server.address();
			if (address === null || typeof address === "string") throw new Error("netproxy: no tls listen address");
			return { server, port: address.port };
		})();
		terminators.set(key, started);
		started.catch(() => terminators.delete(key));
		return started;
	}

	function openUpstream(client: Socket, target: Target, onReady: (upstream: Socket) => void, terminate = false): void {
		if (terminate) {
			decryptorFor(target.host, target.port).then(
				(local) => openSocket(client, { host: LOOPBACK, port: local.port }, onReady),
				() => {
					if (!client.destroyed && !client.writableEnded) respond(client, 502);
				}
			);
			return;
		}
		openSocket(client, options.resolve?.(target.host, target.port) ?? target, onReady);
	}

	function openSocket(client: Socket, where: Target, onReady: (upstream: Socket) => void): void {
		const upstream = connect({ host: where.host, port: where.port, allowHalfOpen: true });
		swallow(upstream);
		open.add(upstream);
		upstream.on("close", () => open.delete(upstream));
		upstream.once("connect", () => onReady(upstream));
		upstream.once("error", () => {
			if (!client.destroyed && !client.writableEnded) respond(client, 502);
		});
	}

	/** `decide`, except that a status fault on a decrypted host opens the tunnel: each decrypted request answers it after the handshake. */
	function verdictFor(host: string, isConnect: boolean, terminated: boolean): Verdict {
		const verdict = decide(conditions, host, isConnect && !terminated, rng);
		return terminated && verdict.act.kind === "status" ? { act: { kind: "go" }, waitMs: 0 } : verdict;
	}

	/** Apply the verdict for one request: reset, hold, answer with a status, or wait and `go`. */
	function admit(client: Socket, target: Target, isConnect: boolean, go: () => void, terminated = false): void {
		const verdict = verdictFor(target.host, isConnect, terminated);
		if (verdict.event) emit(verdict.event);
		if (verdict.count) stats[verdict.count] += 1;
		const { act } = verdict;
		if (act.kind === "reset") reset(client);
		else if (act.kind === "hold") hold(client);
		else if (act.kind === "status") setTimeout(() => respond(client, act.code), verdict.waitMs);
		else if (verdict.waitMs > 0) setTimeout(() => !client.destroyed && go(), verdict.waitMs);
		else go();
	}

	function onHead(client: Socket, raw: string, rest: Buffer): void {
		const parsed = parseHead(raw);
		if (parsed.kind === "bad") {
			respond(client, 400, parsed.reason);
			return;
		}
		hosts.set(client, parsed.target.host);
		const terminated =
			parsed.kind === "connect" && options.tls?.terminate(parsed.target.host, parsed.target.port) === true;
		admit(
			client,
			parsed.target,
			parsed.kind === "connect",
			() => {
				openUpstream(
					client,
					parsed.target,
					(upstream) => {
						if (parsed.kind === "connect") {
							client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
							tunnel(client, upstream, undefined, rest);
						} else {
							tunnel(client, upstream, parsed.head, rest);
						}
					},
					terminated
				);
			},
			terminated
		);
	}

	function onConnection(client: Socket): void {
		stats.connections += 1;
		track(client);
		const { offline } = conditions.params;
		if (offline) {
			emit({ kind: "offline", mode: offline });
			if (offline === "refuse") reset(client);
			else hold(client);
			return;
		}
		let buffered = Buffer.alloc(0);
		const onData = (chunk: Buffer) => {
			buffered = Buffer.concat([buffered, chunk]);
			const end = buffered.indexOf("\r\n\r\n");
			if (end < 0) {
				if (buffered.length > MAX_HEAD) {
					client.off("data", onData);
					respond(client, 400, "request head too large");
				}
				return;
			}
			client.off("data", onData);
			client.pause();
			onHead(client, buffered.subarray(0, end).toString("latin1"), buffered.subarray(end + 4));
		};
		client.on("data", onData);
	}

	const server: Server = createServer({ allowHalfOpen: true }, onConnection);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen({ host: LOOPBACK, port: options.port ?? 0 }, resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("netproxy: no listen address");

	/** Cut established connections whose host is now governed by a fault it was not governed by before. */
	function cutChangedFaults(previous: ProxyConditions["faults"]): void {
		for (const [socket, host] of [...hosts]) {
			const now = faultFor(conditions.faults, host);
			if (!now) continue;
			const was = faultFor(previous, host);
			if (was && JSON.stringify(was) === JSON.stringify(now)) continue;
			socket.destroy();
		}
	}

	function update(change: ConditionsUpdate): void {
		const before = conditions.params.offline;
		const previousFaults = conditions.faults;
		conditions = {
			params: change.params ?? conditions.params,
			faults: change.faults ?? conditions.faults,
		};
		if (before === "blackhole" && conditions.params.offline !== "blackhole") {
			for (const socket of [...held]) socket.destroy();
		}
		// like airplane mode: going offline cuts connections that are already up (keep-alive, open tunnels), it does not just refuse new ones
		if (before === undefined && conditions.params.offline !== undefined) {
			for (const socket of [...open]) socket.destroy();
		}
		// a fault applies per connection at open, so a tunnel that is already up (HTTP/2 keep-alive) would never see it
		cutChangedFaults(previousFaults);
	}

	const status = (): ProxyStatus => ({ ...conditions, pid: process.pid, stats: { ...stats } });
	let closing: Promise<void> | undefined;
	const close = (): Promise<void> => {
		closing ??= (async () => {
			control.stop(true);
			const closed = new Promise<void>((resolve) => server.close(() => resolve()));
			for (const socket of open) socket.destroy();
			const decrypting = await Promise.allSettled([...terminators.values()]);
			for (const result of decrypting) if (result.status === "fulfilled") result.value.server.close();
			await closed;
		})();
		return closing;
	};
	const control = serveControl(
		{ status, update, shutdown: () => void close().then(() => options.onShutdown?.()) },
		token,
		LOOPBACK
	);
	const controlPort = control.port;
	if (controlPort === undefined) throw new Error("netproxy: no control port");

	return {
		handle: { pid: process.pid, host: LOOPBACK, port: address.port, controlPort, token },
		conditions: () => conditions,
		setConditions: update,
		stats: () => ({ ...stats }),
		close,
	};
}
