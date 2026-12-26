import type { Server, ServerWebSocket } from "bun";
import {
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
 * Flow control: once the socket a data frame went to is more than a quarter of `bufferMaxBytes` behind, that
 * channel's sender is told `flow send: false`, and `send: true` once it is back under.
 *
 * It never loses a frame silently: a channel whose peer is more than `bufferMaxBytes` behind, or whose frame `send`
 * reports dropped, fails with a `RELAY` error. (Past its `backpressureLimit` Bun drops the message and only says so
 * in the return value: an upload arrived with a hole in it.)
 */

type DialRole = { role: "dial"; machine: string; ch?: number };
type Role = { role: "host" } | DialRole | { role: "refused"; error: string };

/** how far a peer may fall behind before the channel writing to it is failed */
const DEFAULT_BUFFER_MAX_BYTES = 16 * 1024 * 1024;

/** how often a held sender is looked at again, besides on `drain` */
const RELEASE_POLL_MS = 20;

/** which way data goes: a `runner`-bound channel's sender is its dial, a `caller`-bound one's is the uplink */
type Toward = "runner" | "caller";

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
	stop: () => void;
};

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
	let host: ServerWebSocket<Role> | undefined;
	const dialsByCh = new Map<number, ServerWebSocket<Role>>();
	const dials: string[][] = [];
	const hostFrames: RelayControl[] = [];
	const dataFrames: FakeRelay["dataFrames"] = [];
	const org = o.org === undefined ? "org-1" : o.org;
	const bufferMaxBytes = o.bufferMaxBytes ?? DEFAULT_BUFFER_MAX_BYTES;
	const lowMarkBytes = bufferMaxBytes / 4;
	/** channels whose sender was told to stop, by the direction of their data */
	const held: Record<Toward, Set<number>> = { runner: new Set(), caller: new Set() };
	let nextCh = 1;
	const targetOf = (ch: number, to: Toward) => (to === "runner" ? host : dialsByCh.get(ch));
	const tell = (ch: number, to: Toward, send: boolean) => {
		if (to === "runner") dialsByCh.get(ch)?.send(encodeControl({ t: "flow", send }));
		else host?.send(encodeControl({ t: "flow", ch, send }));
	};
	const forget = (ch: number) => {
		held.runner.delete(ch);
		held.caller.delete(ch);
	};
	const release = () => {
		for (const to of ["runner", "caller"] as const) {
			for (const ch of held[to]) {
				const target = targetOf(ch, to);
				if (target !== undefined && target.getBufferedAmount() > lowMarkBytes) continue;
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
		dialsByCh.delete(ch);
		forget(ch);
		const message = `the fake relay's buffer is full: a frame to the ${to} would have been dropped`;
		dial.send(encodeControl({ t: "error", code: "RELAY", message }));
		dial.close(1011, message.slice(0, 120));
		if (host?.send(encodeControl({ t: "exit", ch, code: 255 })) === 0) host.close(1011, message.slice(0, 120));
	};
	const forward = (ch: number, to: Toward, frame: string | Uint8Array) => {
		const target = targetOf(ch, to);
		if (target === undefined) return;
		// judged before the send, so the `error` / `exit` behind a lagging peer still fits under Bun's own limit
		if (target.getBufferedAmount() > bufferMaxBytes || target.send(frame) === 0) return fail(ch, to);
		if (typeof frame === "string" || held[to].has(ch) || target.getBufferedAmount() <= lowMarkBytes) return;
		held[to].add(ch);
		tell(ch, to, false);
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
		if (c?.t === "exit" && c.ch !== undefined) {
			forward(c.ch, "caller", JSON.stringify({ t: "exit", code: c.code }));
			dialsByCh.delete(c.ch);
			forget(c.ch);
		}
	};
	let restarts = o.restartDials ?? 0;
	const openDial = (ws: ServerWebSocket<Role>, dial: DialRole, cmd: string[]) => {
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
		if (c?.t === "open") openDial(ws, dial, c.cmd);
		else if (c?.t === "eof" && dial.ch !== undefined) {
			forward(dial.ch, "runner", JSON.stringify({ t: "eof", ch: dial.ch }));
		}
	};
	const listed = (): Record<string, unknown> => ({
		id: hostId,
		name: o.name ?? "mini",
		status: o.status ?? (host !== undefined ? "online" : "offline"),
		policy: { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false },
		version: null,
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
			// twice the cap checked in `forward`, so this limit is never what decides
			backpressureLimit: bufferMaxBytes * 2,
			open(ws) {
				if (ws.data.role === "refused") {
					ws.send(ws.data.error);
					ws.close();
					return;
				}
				if (ws.data.role !== "host") return;
				host = ws;
				if (o.policy !== undefined) ws.send(encodeControl(o.policy));
			},
			message(ws, message) {
				if (ws.data.role === "host") onHost(message);
				else if (ws.data.role === "dial") onDial(ws, ws.data, message);
			},
			drain: release,
			close(ws) {
				if (ws.data.role === "host") host = undefined;
				// the caller left while its command still ran: the relay ends that channel on the host
				if (ws.data.role === "dial" && ws.data.ch !== undefined && dialsByCh.delete(ws.data.ch)) {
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
