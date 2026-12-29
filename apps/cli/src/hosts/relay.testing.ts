import { randomBytes } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
import { overOneWrite } from "./relay-flow";
import {
	DIRECT_CAP,
	decodeControl,
	decodeData,
	encodeControl,
	encodeData,
	type RelayControl,
	type RelayPolicy,
} from "./relay-protocol";

/**
 * A stand-in for the relay: `GET /v1/hosts` for the user token, the host's uplink at
 * `/v1/hosts/uplink`, laptop dials at `/v1/hosts/<id>/dial`. Routes channels exactly as the protocol in
 * `relay-protocol.ts` says, and stamps the owner from the dial's `X-Warden-Machine`, the user and the org. Sends
 * `policy` (when given) as the host connects, keeps every control frame the host sent in `hostFrames` and the size of
 * every data frame in `dataFrames`, and tells the host to end (`exit`) a channel whose dial went away mid-command.
 *
 * Flow control, per socket that data is going to, with L = `bufferMaxBytes` and the bytes queued on it as its backlog:
 * 1. After any frame leaves the backlog over L/4, every channel feeding that socket that was not yet told gets
 *    `flow send: false` (all dials for the runner's socket, its one channel for a caller's). Back under L/4, each gets
 *    `send: true`.
 * 2. From `send: false` to `send: true` each channel counts the data bytes (frames as they are on the wire, header
 *    included) it forwards to that socket. The frame that took the backlog over L/4 is not counted.
 * 3. A channel is ended only when the backlog is over L AND its own count is over L. One that waits when asked
 *    overshoots by less than L, so it is never ended for another channel's bytes.
 * 4. Hard cap: with the backlog over 4 x L, the channel that sends next is ended, whatever it sent.
 * Rules 3 and 4 are applied before a frame is sent, to control frames (`open`, `eof`, `exit`) too; those are not counted.
 *
 * `flowReport()` says where every channel stands, for a test whose upload stopped or was ended.
 *
 * It never loses a frame silently: a channel ended by rule 3 or 4 fails with a `RELAY` error. What a socket cannot take
 * yet waits in its `Outbox`, never in Bun's own buffer. (Past its `backpressureLimit` Bun drops the message and only
 * says so in the return value: an upload arrived with a hole in it.)
 *
 * A runner that goes away ends every channel with `HOST_OFFLINE`.
 *
 * `network: "tailnet"` makes the runner Tailscale only: it is told once its `hello` lists the cap, laptops get tickets
 * at `POST /v1/hosts/<id>/direct-tickets`, each `direct-check` is answered from those, and every dial here is refused.
 */

type DialRole = { role: "dial"; machine: string; ch?: number };
type Role = { role: "host" } | DialRole | { role: "refused"; error: string };

/** L in the flow control rule above */
const DEFAULT_BUFFER_MAX_BYTES = 16 * 1024 * 1024;

/** how often a held sender is looked at again, besides on `drain` */
const RELEASE_POLL_MS = 20;

/** One socket and the frames it is still to be sent, handed over no more than one write at a time (`SEND_MAX_BYTES`). */
class Outbox {
	private readonly waiting: { frame: string | Uint8Array; bytes: number }[] = [];
	private waitingBytes = 0;
	private closing: { code: number; reason: string } | undefined;

	constructor(private readonly ws: ServerWebSocket<Role>) {}

	backlog(): number {
		return this.waitingBytes + this.ws.getBufferedAmount();
	}

	send(frame: string | Uint8Array): void {
		if (this.closing !== undefined) return;
		const bytes = typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
		this.waiting.push({ frame, bytes });
		this.waitingBytes += bytes;
		this.flush();
	}

	/** close the socket once everything before it went */
	close(code: number, reason: string): void {
		this.closing ??= { code, reason };
		this.flush();
	}

	flush(): void {
		for (let next = this.waiting[0]; next !== undefined; next = this.waiting[0]) {
			if (overOneWrite(this.ws.getBufferedAmount(), next.bytes)) return;
			this.waiting.shift();
			this.waitingBytes -= next.bytes;
			this.ws.send(next.frame);
		}
		if (this.closing !== undefined) this.ws.close(this.closing.code, this.closing.reason);
	}
}

/** which way data goes: a `runner`-bound channel's sender is its dial, a `caller`-bound one's is the uplink */
type Toward = "runner" | "caller";

/** one channel's part in `flowReport`, kept after it ended */
type ChannelLog = { bytes: Record<Toward, number>; told: number; eof: boolean; end?: string };

const PROTOCOL_ERROR = 1002;

/** 1002 = the peer could not read ours; Bun reports its own reader's complaint as 1006 with the reason (a cut has none) */
const framingBroke = (code: number, reason: string) =>
	code === PROTOCOL_ERROR || (code === 1006 && reason.startsWith("Received "));

export type FakeRelay = {
	/** the http base (`GET /v1/hosts`, laptop dials) */
	url: string;
	/** the same server as an enrollment's `relayUrl` */
	relayUrl: string;
	hostId: string;
	/** dials seen: the command lines asked for */
	dials: string[][];
	/** control frames the host sent, in order (`hello` first, then `stat`, `exit`…) */
	hostFrames: RelayControl[];
	/** binary frames that crossed, in order: who sent it and its size on the wire (header included) */
	dataFrames: { from: "dial" | "host"; bytes: number }[];
	/** the command words a Tailscale-only runner asked about, in order */
	directChecks: string[];
	/** the bytes queued for the runner, then a line per channel: data forwarded, whether it waits, how it ended */
	flowReport: () => string;
	/** sockets that ended because one side could not read the other's framing: `<role>: <code> <reason>` */
	brokenSockets: string[];
	stop: () => void;
};

const NO_LIMITS: RelayPolicy = { t: "policy", maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false };
const TICKET_TTL_MS = 5 * 60_000;

const DIRECT_ONLY: RelayControl = {
	t: "error",
	code: "HOST_DIRECT_ONLY",
	message: "this runner only accepts connections over Tailscale: update warden and join its tailnet",
};

/** The relay's and the API's part in dials that go straight to the runner. */
function directDials(owner: { user: string; org: string }, tell: (frame: RelayControl) => void) {
	/** ticket → the machine it was made for */
	const tickets = new Map<string, string>();
	const checks: string[] = [];
	let addr: string | null = null;
	return {
		checks,
		onFrame(frame: RelayControl | undefined): void {
			if (frame?.t === "direct-ready") addr = frame.addr;
			if (frame?.t !== "direct-check") return;
			checks.push(frame.word);
			const machineId = tickets.get(frame.ticket);
			if (machineId === undefined) tell({ t: "direct-deny", id: frame.id, code: "HOST_AUTH" });
			else tell({ t: "direct-grant", id: frame.id, owner: { machineId, ...owner } });
		},
		mint(machine: string): Response {
			if (addr === null)
				return Response.json({ code: "HOST_DIRECT_UNAVAILABLE", error: "no address" }, { status: 409 });
			const ticket = `wdt_${randomBytes(32).toString("base64url")}`;
			tickets.set(ticket, machine);
			const expiresAt = new Date(Date.now() + TICKET_TTL_MS).toISOString();
			return Response.json({ ticket, expiresAt, directUrl: `ws://${addr}` });
		},
	};
}

export function startFakeRelay(o: {
	hostToken: string;
	userToken: string;
	hostId?: string;
	name?: string;
	expiresAt?: number;
	user?: string;
	/** the org stamped on every `open` (default "org-1"; null = none, like a proto 1 relay) */
	org?: string | null;
	policy?: RelayPolicy;
	/** laptops reach this runner over its tailnet only */
	network?: "tailnet";
	/** the status `GET /v1/hosts` reports (default: online while the uplink is up, else offline) */
	status?: "pending" | "online" | "offline" | "paused";
	/**
	 * refuse every dial with this `error` frame, the way the relay does for pause, no access or a full channel table;
	 * a string is sent as is (a frame from a newer relay, say)
	 */
	refuseDials?: Extract<RelayControl, { t: "error" }> | string;
	/** default 16 MiB */
	bufferMaxBytes?: number;
	/** end this many dials the way a restarting relay does, right after their `open`: one `error` frame, then a 1012 close */
	restartDials?: number;
	/** answer dials itself (no uplink needed): stdout and exit code per command line */
	answer?: (cmd: string[]) => { stdout: string; code: number };
}): FakeRelay {
	const hostId = o.hostId ?? "h1";
	const user = o.user ?? "me@example.com";
	const outboxes = new WeakMap<ServerWebSocket<Role>, Outbox>();
	const outboxOf = (ws: ServerWebSocket<Role>): Outbox => {
		const outbox = outboxes.get(ws) ?? new Outbox(ws);
		outboxes.set(ws, outbox);
		return outbox;
	};
	let host: Outbox | undefined;
	const dialsByCh = new Map<number, Outbox>();
	const dials: string[][] = [];
	const hostFrames: RelayControl[] = [];
	const dataFrames: FakeRelay["dataFrames"] = [];
	const brokenSockets: string[] = [];
	const org = o.org === undefined ? "org-1" : o.org;
	const bufferMaxBytes = o.bufferMaxBytes ?? DEFAULT_BUFFER_MAX_BYTES;
	const lowMarkBytes = bufferMaxBytes / 4;
	const hardCapBytes = bufferMaxBytes * 4;
	/** channels told to wait, by the direction of their data, each with the data bytes it forwarded since */
	const held: Record<Toward, Map<number, number>> = { runner: new Map(), caller: new Map() };
	const logs = new Map<number, ChannelLog>();
	const direct = directDials({ user, org: org ?? "org-1" }, (frame) => host?.send(encodeControl(frame)));
	let nextCh = 1;
	const targetOf = (ch: number, to: Toward) => (to === "runner" ? host : dialsByCh.get(ch));
	const endLog = (ch: number, end: string) => {
		const log = logs.get(ch);
		if (log !== undefined) log.end ??= end;
	};
	const tell = (ch: number, to: Toward, send: boolean) => {
		const log = logs.get(ch);
		if (log !== undefined && !send) log.told++;
		if (to === "runner") dialsByCh.get(ch)?.send(encodeControl({ t: "flow", send }));
		else host?.send(encodeControl({ t: "flow", ch, send }));
	};
	const forget = (ch: number) => {
		held.runner.delete(ch);
		held.caller.delete(ch);
	};
	const release = () => {
		host?.flush();
		for (const dial of dialsByCh.values()) dial.flush();
		for (const to of ["runner", "caller"] as const) {
			for (const ch of held[to].keys()) {
				const target = targetOf(ch, to);
				if (target !== undefined && target.backlog() > lowMarkBytes) continue;
				held[to].delete(ch);
				if (target !== undefined) tell(ch, to, true);
			}
		}
	};
	const releasing = setInterval(release, RELEASE_POLL_MS);
	releasing.unref();
	/** end channel `ch` both ways, saying which side lost a frame: the dial gets the reason, the host an `exit` */
	const fail = (ch: number, to: Toward) => {
		const dial = dialsByCh.get(ch);
		if (dial === undefined) return;
		const sent = held[to].get(ch) ?? 0;
		endLog(ch, `ended by the relay: ${targetOf(ch, to)?.backlog() ?? 0} bytes queued, ${sent} sent since told to wait`);
		dialsByCh.delete(ch);
		forget(ch);
		const message = `the fake relay's buffer is full: a frame to the ${to} would have been dropped`;
		dial.send(encodeControl({ t: "error", code: "RELAY", message }));
		dial.close(1011, message.slice(0, 120));
		host?.send(encodeControl({ t: "exit", ch, code: 255 }));
	};
	/** the runner is gone, and every channel with it */
	const endDials = () => {
		for (const [ch, dial] of dialsByCh) {
			endLog(ch, "the runner went away");
			dialsByCh.delete(ch);
			forget(ch);
			dial.send(encodeControl({ t: "error", code: "HOST_OFFLINE", message: `${hostId} went away` }));
			dial.close(1000, "");
		}
	};
	/** tell every channel feeding the socket that channel `ch` sends `to` to wait */
	const holdFeeders = (ch: number, to: Toward) => {
		for (const feeder of to === "runner" ? dialsByCh.keys() : [ch]) {
			if (held[to].has(feeder)) continue;
			held[to].set(feeder, 0);
			tell(feeder, to, false);
		}
	};
	const forward = (ch: number, to: Toward, frame: string | Uint8Array) => {
		const target = targetOf(ch, to);
		if (target === undefined) return;
		const backlog = target.backlog();
		const sentSinceHold = held[to].get(ch);
		const ignored = backlog > bufferMaxBytes && (sentSinceHold ?? 0) > bufferMaxBytes;
		if (ignored || backlog > hardCapBytes) return fail(ch, to);
		target.send(frame);
		const log = logs.get(ch);
		if (log !== undefined && typeof frame !== "string") log.bytes[to] += frame.byteLength;
		if (sentSinceHold !== undefined && typeof frame !== "string") held[to].set(ch, sentSinceHold + frame.byteLength);
		if (target.backlog() > lowMarkBytes) holdFeeders(ch, to);
	};
	const onHost = (message: string | Buffer) => {
		if (typeof message !== "string") {
			dataFrames.push({ from: "host", bytes: message.byteLength });
			const d = decodeData(new Uint8Array(message));
			if (d) forward(d.ch, "caller", encodeData(d.stream, 0, d.payload));
			return;
		}
		const c = decodeControl(message);
		if (c !== undefined) hostFrames.push(c);
		direct.onFrame(c);
		if (c?.t === "hello" && o.network !== undefined && c.caps.includes(DIRECT_CAP)) {
			host?.send(encodeControl({ ...(o.policy ?? NO_LIMITS), network: o.network }));
		}
		if (c?.t === "exit" && c.ch !== undefined) {
			forward(c.ch, "caller", JSON.stringify({ t: "exit", code: c.code }));
			endLog(c.ch, `exit ${c.code}`);
			dialsByCh.delete(c.ch);
			forget(c.ch);
		}
	};
	let restarts = o.restartDials ?? 0;
	const openDial = (ws: Outbox, dial: DialRole, cmd: string[]) => {
		dials.push(cmd);
		if (restarts > 0) {
			restarts--;
			ws.send(encodeControl({ t: "error", code: "RELAY", message: "the relay is restarting; try again" }));
			ws.close(1012, "restarting");
			return;
		}
		if (o.answer !== undefined) {
			const { stdout, code } = o.answer(cmd);
			ws.send(encodeData(1, 0, new TextEncoder().encode(stdout)));
			ws.send(JSON.stringify({ t: "exit", code }));
			return;
		}
		if (host === undefined) {
			ws.send(JSON.stringify({ t: "error", code: "HOST_OFFLINE", message: `${hostId} is not connected` }));
			return;
		}
		const ch = nextCh++;
		dial.ch = ch;
		dialsByCh.set(ch, ws);
		logs.set(ch, { bytes: { runner: 0, caller: 0 }, told: 0, eof: false });
		const owner = { machineId: dial.machine, user, ...(org !== null ? { org } : {}) };
		forward(ch, "runner", JSON.stringify({ t: "open", ch, cmd, owner }));
	};
	const onDial = (ws: ServerWebSocket<Role>, dial: DialRole, message: string | Buffer) => {
		if (typeof message !== "string") {
			dataFrames.push({ from: "dial", bytes: message.byteLength });
			const d = decodeData(new Uint8Array(message));
			if (d && dial.ch !== undefined) forward(dial.ch, "runner", encodeData(d.stream, dial.ch, d.payload));
			return;
		}
		const c = decodeControl(message);
		if (c?.t === "open") openDial(outboxOf(ws), dial, c.cmd);
		else if (c?.t === "eof" && dial.ch !== undefined) {
			const log = logs.get(dial.ch);
			if (log !== undefined) log.eof = true;
			forward(dial.ch, "runner", JSON.stringify({ t: "eof", ch: dial.ch }));
		}
	};
	const channelLine = (ch: number, { bytes, told, eof, end }: ChannelLog) => {
		const waiting = held.runner.has(ch) || held.caller.has(ch) ? "waiting" : "not waiting";
		const sent = `${bytes.runner} bytes to the runner, ${bytes.caller} to the caller`;
		return `channel ${ch}: ${sent}, ${waiting} (told ${told}x)${eof ? ", eof" : ""}, ${end ?? "open"}`;
	};
	const flowReport = () =>
		[
			host === undefined ? "no runner connected" : `${host.backlog()} bytes queued for the runner`,
			...[...logs].map(([ch, log]) => channelLine(ch, log)),
		].join("\n");
	const listed = (): Record<string, unknown> => ({
		id: hostId,
		name: o.name ?? "mini",
		status: o.status ?? (host !== undefined ? "online" : "offline"),
		policy: { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false },
		version: null,
		...(o.network !== undefined ? { network: o.network } : {}),
		relayUrl: `ws://127.0.0.1:${server.port}`,
		...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}),
	});
	/** A1: a dial is refused after the upgrade, with one `error` frame and a close (a client cannot read an HTTP status) */
	const refuse = (srv: Server<Role>, req: Request, error: RelayControl | string) =>
		upgrade(srv, req, { role: "refused", error: typeof error === "string" ? error : encodeControl(error) });
	const upgrade = (srv: Server<Role>, req: Request, data: Role) =>
		srv.upgrade(req, { data }) ? undefined : new Response("no", { status: 400 });
	type Route = { token: string; serve: (srv: Server<Role>, req: Request) => Response | undefined };
	const routes = new Map<string, Route>([
		["/v1/hosts", { token: o.userToken, serve: () => Response.json([listed()]) }],
		["/v1/hosts/uplink", { token: o.hostToken, serve: (srv, req) => upgrade(srv, req, { role: "host" }) }],
		[
			`/v1/hosts/${hostId}/direct-tickets`,
			{ token: o.userToken, serve: (_srv, req) => direct.mint(req.headers.get("x-warden-machine") ?? "") },
		],
	]);
	const bearer = (req: Request) => req.headers.get("authorization")?.replace(/^Bearer /, "");
	const dialRoute = (srv: Server<Role>, req: Request, path: string): Response | undefined => {
		if (bearer(req) !== o.userToken) {
			return refuse(srv, req, {
				t: "error",
				code: "HOST_AUTH",
				message: "your session is not valid; run `warden login`",
			});
		}
		if (path !== `/v1/hosts/${hostId}/dial`) {
			return refuse(srv, req, { t: "error", code: "HOST_UNKNOWN", message: "no such host, or you may not use it" });
		}
		if (o.network !== undefined) return refuse(srv, req, DIRECT_ONLY);
		if (o.refuseDials !== undefined) return refuse(srv, req, o.refuseDials);
		return upgrade(srv, req, { role: "dial", machine: req.headers.get("x-warden-machine") ?? "" });
	};
	const server: Server<Role> = Bun.serve<Role>({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req, srv) {
			const path = new URL(req.url).pathname;
			if (/^\/v1\/hosts\/[^/]+\/dial$/.test(path)) return dialRoute(srv, req, path);
			const route = routes.get(path);
			if (route === undefined) return new Response("not found", { status: 404 });
			if (bearer(req) !== route.token) return new Response("unauthorized", { status: 401 });
			return route.serve(srv, req);
		},
		websocket: {
			// well past what an `Outbox` hands over, so this limit is never what decides
			backpressureLimit: hardCapBytes + bufferMaxBytes,
			open(ws) {
				if (ws.data.role === "refused") {
					ws.send(ws.data.error);
					ws.close();
					return;
				}
				if (ws.data.role !== "host") return;
				host = outboxOf(ws);
				if (o.policy !== undefined && o.network === undefined) host.send(encodeControl(o.policy));
			},
			message(ws, message) {
				if (ws.data.role === "host") onHost(message);
				else if (ws.data.role === "dial") onDial(ws, ws.data, message);
			},
			drain(ws) {
				// not in this callback: Bun holds small frames back until it returns, does not count them as buffered, and
				// writes every frame sent after one together with it
				setImmediate(() => {
					// a dial that was ended is in no table any more, and may still have its reason to be sent
					outboxOf(ws).flush();
					release();
				});
			},
			close(ws, code, reason) {
				if (framingBroke(code, reason)) brokenSockets.push(`${ws.data.role}: ${code} ${reason}`.trim());
				if (ws.data.role === "host" && host === outboxOf(ws)) {
					host = undefined;
					endDials();
				}
				// the caller left while its command still ran: the relay ends that channel on the host
				if (ws.data.role === "dial" && ws.data.ch !== undefined && dialsByCh.delete(ws.data.ch)) {
					endLog(ws.data.ch, "the caller left");
					forget(ws.data.ch);
					host?.send(encodeControl({ t: "exit", ch: ws.data.ch, code: 255 }));
				}
			},
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		relayUrl: `ws://127.0.0.1:${server.port}`,
		hostId,
		dials,
		hostFrames,
		dataFrames,
		directChecks: direct.checks,
		flowReport,
		brokenSockets,
		stop: () => {
			clearInterval(releasing);
			server.stop(true);
		},
	};
}

export type FakeHostsApi = {
	/** the API base (`WARDEN_API_URL`): a different origin from any relay, so nothing can derive one from the other */
	url: string;
	/** `GET /v1/hosts` calls seen */
	calls: number;
	stop: () => void;
};

/** warden-api's `GET /v1/hosts` alone, on its own origin; `hosts()` is read on every call. */
export function startFakeHostsApi(o: { userToken: string; hosts: () => unknown[] }): FakeHostsApi {
	const api: FakeHostsApi = { url: "", calls: 0, stop: () => {} };
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req) {
			if (new URL(req.url).pathname !== "/v1/hosts") return Response.json({ code: "NOT_FOUND" }, { status: 404 });
			if (req.headers.get("authorization") !== `Bearer ${o.userToken}`) {
				return Response.json({ success: false, error: "no session" }, { status: 401 });
			}
			api.calls++;
			return Response.json(o.hosts());
		},
	});
	api.url = `http://127.0.0.1:${server.port}`;
	api.stop = () => server.stop(true);
	return api;
}
