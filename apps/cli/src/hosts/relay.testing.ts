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
 * A stand-in for the relay (P4 builds the real one): `GET /v1/hosts` for the user token, the host's uplink at
 * `/v1/hosts/uplink`, laptop dials at `/v1/hosts/<id>/dial`. Routes channels exactly as the protocol in
 * `relay-protocol.ts` says, and stamps the owner from the dial's `X-Warden-Machine`, the user and the org. Sends
 * `policy` (when given) as the host connects, and keeps every control frame the host sent in `hostFrames`.
 */

type DialRole = { role: "dial"; machine: string; ch?: number };
type Role = { role: "host" } | DialRole;

export type FakeRelay = {
	/** the http base (`GET /v1/hosts`, laptop dials) */
	url: string;
	/** the same server as an enrolment's `relayUrl` */
	relayUrl: string;
	hostId: string;
	/** dials seen: the command lines asked for */
	dials: string[][];
	/** control frames the host sent, in order (`hello` first, then `stat`, `exit`…) */
	hostFrames: RelayControl[];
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
}): FakeRelay {
	const hostId = o.hostId ?? "h1";
	const user = o.user ?? "me@example.com";
	let host: ServerWebSocket<Role> | undefined;
	const dialsByCh = new Map<number, ServerWebSocket<Role>>();
	const dials: string[][] = [];
	const hostFrames: RelayControl[] = [];
	const org = o.org === undefined ? "org-1" : o.org;
	let nextCh = 1;
	const onHost = (message: string | Buffer) => {
		if (typeof message !== "string") {
			const d = decodeData(new Uint8Array(message));
			if (d) dialsByCh.get(d.ch)?.send(encodeData(d.stream, 0, d.payload));
			return;
		}
		const c = decodeControl(message);
		if (c !== undefined) hostFrames.push(c);
		if (c?.t === "exit" && c.ch !== undefined) {
			dialsByCh.get(c.ch)?.send(JSON.stringify({ t: "exit", code: c.code }));
			dialsByCh.delete(c.ch);
		}
	};
	const openDial = (ws: ServerWebSocket<Role>, dial: DialRole, cmd: string[]) => {
		dials.push(cmd);
		if (host === undefined) {
			ws.send(JSON.stringify({ t: "error", code: "HOST_OFFLINE", message: `${hostId} is not connected` }));
			return;
		}
		const ch = nextCh++;
		dial.ch = ch;
		dialsByCh.set(ch, ws);
		host.send(
			JSON.stringify({ t: "open", ch, cmd, owner: { machineId: dial.machine, user, ...(org !== null ? { org } : {}) } })
		);
	};
	const onDial = (ws: ServerWebSocket<Role>, dial: DialRole, message: string | Buffer) => {
		if (typeof message !== "string") {
			const d = decodeData(new Uint8Array(message));
			if (d && dial.ch !== undefined) host?.send(encodeData(d.stream, dial.ch, d.payload));
			return;
		}
		const c = decodeControl(message);
		if (c?.t === "open") openDial(ws, dial, c.cmd);
		else if (c?.t === "eof" && dial.ch !== undefined) host?.send(JSON.stringify({ t: "eof", ch: dial.ch }));
	};
	const listed = () => ({
		id: hostId,
		name: o.name ?? "mini",
		status: host !== undefined ? "online" : "offline",
		...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}),
	});
	const upgrade = (srv: Server<Role>, req: Request, data: Role) =>
		srv.upgrade(req, { data }) ? undefined : new Response("no", { status: 400 });
	type Route = { token: string; serve: (srv: Server<Role>, req: Request) => Response | undefined };
	const routes = new Map<string, Route>([
		["/v1/hosts", { token: o.userToken, serve: () => Response.json([listed()]) }],
		["/v1/hosts/uplink", { token: o.hostToken, serve: (srv, req) => upgrade(srv, req, { role: "host" }) }],
		[
			`/v1/hosts/${hostId}/dial`,
			{
				token: o.userToken,
				serve: (srv, req) => upgrade(srv, req, { role: "dial", machine: req.headers.get("x-warden-machine") ?? "" }),
			},
		],
	]);
	const bearer = (req: Request) => req.headers.get("authorization")?.replace(/^Bearer /, "");
	const server = Bun.serve<Role>({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req, srv) {
			const path = new URL(req.url).pathname;
			const route = routes.get(path);
			if (route === undefined) return new Response("not found", { status: 404 });
			if (bearer(req) !== route.token) return new Response("unauthorized", { status: 401 });
			return route.serve(srv, req);
		},
		websocket: {
			open(ws) {
				if (ws.data.role !== "host") return;
				host = ws;
				if (o.policy !== undefined) ws.send(encodeControl(o.policy));
			},
			message(ws, message) {
				if (ws.data.role === "host") onHost(message);
				else onDial(ws, ws.data, message);
			},
			close(ws) {
				if (ws.data.role === "host") host = undefined;
			},
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		relayUrl: `ws://127.0.0.1:${server.port}`,
		hostId,
		dials,
		hostFrames,
		stop: () => server.stop(true),
	};
}
