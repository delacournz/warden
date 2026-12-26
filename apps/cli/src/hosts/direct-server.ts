import { RELAY_LIMITS } from "./relay-protocol";

/** One laptop's socket, as the runner drives it. */
export type DirectSocket = {
	send: (frame: string | Uint8Array) => void;
	/** what was sent before goes out first */
	close: (code: number, reason: string) => void;
	/** bytes taken that are not on the wire yet */
	backlog: () => number;
};

export type DirectSocketHandlers = { message: (data: string | Uint8Array) => void; close: () => void };

/** What an upgrade request says about itself. */
export type DirectRequest = {
	peer: string;
	path: string;
	authorization: string | null;
	origin: string | null;
};

export type ListenOptions = {
	hostname: string;
	port: number;
	/** the HTTP status that refuses it, or the ticket it carries */
	admit: (request: DirectRequest) => { refuse: number } | { ticket: string };
	opened: (socket: DirectSocket, dial: { peer: string; ticket: string }) => DirectSocketHandlers;
};

/** `stop`: takes no more; sockets that are still flushing get a moment, then are cut. */
export type Listening = { port: number; stop: () => void };

/** Throws when it cannot bind. */
export type Listen = (o: ListenOptions) => Listening;

const STOP_FLUSH_MS = 1_000;
/** a peer that answers no ping for this long is gone; a quiet one that does is kept */
const IDLE_TIMEOUT_S = 120;

type SocketData = { peer: string; ticket: string; handlers?: DirectSocketHandlers };

export const bunListen: Listen = (o) => {
	const server = Bun.serve<SocketData>({
		hostname: o.hostname,
		port: o.port,
		fetch: (request, self) => {
			const peer = self.requestIP(request)?.address ?? "";
			const admitted = o.admit({
				peer,
				path: new URL(request.url).pathname,
				authorization: request.headers.get("authorization"),
				origin: request.headers.get("origin"),
			});
			if ("refuse" in admitted) return new Response(null, { status: admitted.refuse });
			const upgraded = self.upgrade(request, { data: { peer, ticket: admitted.ticket } });
			return upgraded ? undefined : new Response(null, { status: 426 });
		},
		websocket: {
			// a little above the largest frame, as on the relay
			maxPayloadLength: RELAY_LIMITS.maxFrameBytes + 64 * 1024,
			// past its default Bun drops frames silently; the channel waits on `backlog` instead
			backpressureLimit: 0,
			idleTimeout: IDLE_TIMEOUT_S,
			sendPings: true,
			open: (ws) => {
				const { peer, ticket } = ws.data;
				ws.data.handlers = o.opened(
					{
						send: (frame) => void ws.send(frame),
						close: (code, reason) => ws.close(code, reason),
						backlog: () => ws.getBufferedAmount(),
					},
					{ peer, ticket }
				);
			},
			message: (ws, data) => ws.data.handlers?.message(data),
			close: (ws) => ws.data.handlers?.close(),
		},
	});
	return {
		port: server.port ?? o.port,
		stop: () => {
			void server.stop(false);
			setTimeout(() => void server.stop(true), STOP_FLUSH_MS).unref();
		},
	};
};
