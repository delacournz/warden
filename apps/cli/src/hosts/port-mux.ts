import type { Socket } from "node:net";

/**
 * Many TCP connections over one pipe: how `warden dev --host` reaches Metro on this machine through a relay, which
 * carries a command's stdin and stdout but no port forward. The host's end listens and `accept`s; the laptop's end
 * `dial`s its own Metro for each connection the host opens. A frame names a connection by number, never by address,
 * so the host cannot choose what is dialled.
 *
 * A frame: byte 0 the type, bytes 1-4 the connection, 5-8 the payload's length (both big-endian uint32), the payload.
 * Each connection may have {@link MUX_LIMITS}`.window` bytes on their way; `credit` gives back what the reading socket
 * took, so one that stops reading stalls only itself and nothing piles up in memory.
 */

export const MUX_VERSION = 1;

export const MUX_LIMITS = {
	/** the largest payload: with its header, still one of the relay's writes (`SEND_MAX_BYTES`) */
	payload: 32 * 1024,
	/** per connection and direction; about 5 MB/s each at a 200 ms round trip */
	window: 1024 * 1024,
	connections: 64,
} as const;

const HEADER = 9;
const TYPES = ["message", "open", "data", "end", "reset", "credit"] as const;
type FrameType = (typeof TYPES)[number];

const EMPTY = new Uint8Array(0);

export function muxFrame(type: FrameType, id: number, payload: Uint8Array = EMPTY): Uint8Array {
	const frame = new Uint8Array(HEADER + payload.length);
	const view = new DataView(frame.buffer);
	view.setUint8(0, TYPES.indexOf(type));
	view.setUint32(1, id);
	view.setUint32(5, payload.length);
	frame.set(payload, HEADER);
	return frame;
}

function creditFrame(id: number, bytes: number): Uint8Array {
	const payload = new Uint8Array(4);
	new DataView(payload.buffer).setUint32(0, bytes);
	return muxFrame("credit", id, payload);
}

type Frame = { type: FrameType; id: number; payload: Uint8Array };

/** Frames out of a byte stream cut anywhere; the `string` is why it cannot be one. */
function frameReader(onFrame: (frame: Frame) => void): (chunk: Uint8Array) => string | undefined {
	let rest: Uint8Array = EMPTY;
	return (chunk) => {
		rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
		while (rest.length >= HEADER) {
			const view = new DataView(rest.buffer, rest.byteOffset, rest.byteLength);
			const type = TYPES[view.getUint8(0)];
			const length = view.getUint32(5);
			if (type === undefined) return "a frame of an unknown type";
			if (length > MUX_LIMITS.payload) return "a frame over the size limit";
			if (rest.length < HEADER + length) return undefined;
			const frame = { type, id: view.getUint32(1), payload: rest.slice(HEADER, HEADER + length) };
			rest = rest.subarray(HEADER + length);
			onFrame(frame);
		}
		return undefined;
	};
}

type Connection = {
	socket: Socket;
	/** read from the socket, not yet allowed to go */
	waiting: Uint8Array[];
	/** bytes the other end will still take */
	credit: number;
	/** the socket said it has no more; `end` goes once `waiting` is empty */
	readAll: boolean;
	sentEnd: boolean;
	gotEnd: boolean;
	/** bytes received that the socket has not taken yet */
	unwritten: number;
	/** bytes it took that the other end has not been told of */
	owed: number;
};

export type PortMuxOptions = {
	send: (frame: Uint8Array) => void;
	/** the other end broke the protocol: nothing more is read, and every connection is closed */
	onBroken: (why: string) => void;
	/** a connection for each one the other end opens; without it this end only `accept`s */
	dial?: () => Socket;
	onMessage?: (message: unknown) => void;
};

export type PortMux = {
	/** bytes from the other end, cut anywhere */
	feed: (chunk: Uint8Array) => void;
	/** carry a connection made to this end */
	accept: (socket: Socket) => void;
	/** a JSON message to the other end's `onMessage` */
	say: (message: unknown) => void;
	stop: () => void;
	size: () => number;
};

function parseMessage(payload: Uint8Array): unknown {
	try {
		return JSON.parse(new TextDecoder().decode(payload));
	} catch {
		return undefined;
	}
}

export function createPortMux(o: PortMuxOptions): PortMux {
	const live = new Map<number, Connection>();
	let nextId = 1;
	let stopped = false;

	const drop = (id: number, c: Connection): void => {
		if (live.get(id) === c) live.delete(id);
		c.waiting = [];
		// a cut, not a polite end: a server that allows half-open connections would keep this one
		if (!c.socket.destroyed) c.socket.resetAndDestroy();
	};
	const stop = (): void => {
		stopped = true;
		for (const [id, c] of live) drop(id, c);
	};
	const broken = (why: string): void => {
		if (stopped) return;
		stop();
		o.onBroken(why);
	};
	const reset = (id: number, c: Connection): void => {
		if (live.get(id) !== c) return;
		drop(id, c);
		o.send(muxFrame("reset", id));
	};
	const settle = (id: number, c: Connection): void => {
		if (c.sentEnd && c.gotEnd && live.get(id) === c) live.delete(id);
	};

	/** Send what the credit allows; the socket is read again only once nothing waits. */
	const pump = (id: number, c: Connection): void => {
		for (let next = c.waiting[0]; next !== undefined && c.credit > 0; next = c.waiting[0]) {
			const part = next.subarray(0, Math.min(c.credit, MUX_LIMITS.payload));
			c.credit -= part.length;
			if (part.length === next.length) c.waiting.shift();
			else c.waiting[0] = next.subarray(part.length);
			o.send(muxFrame("data", id, part));
		}
		if (c.waiting.length > 0) return void c.socket.pause();
		if (!c.readAll) return void c.socket.resume();
		if (c.sentEnd) return;
		c.sentEnd = true;
		o.send(muxFrame("end", id));
		settle(id, c);
	};

	const carry = (id: number, socket: Socket): void => {
		const c: Connection = {
			socket,
			waiting: [],
			credit: MUX_LIMITS.window,
			readAll: false,
			sentEnd: false,
			gotEnd: false,
			unwritten: 0,
			owed: 0,
		};
		live.set(id, c);
		socket.setNoDelay(true);
		socket.on("data", (chunk: Uint8Array) => {
			if (live.get(id) !== c) return;
			c.waiting.push(chunk);
			pump(id, c);
		});
		socket.on("end", () => {
			c.readAll = true;
			if (live.get(id) === c) pump(id, c);
		});
		socket.on("error", () => reset(id, c));
		// closed without an `end`: cut. After one, what was read may still be waiting for credit
		socket.on("close", () => {
			if (!c.readAll || !c.gotEnd) reset(id, c);
		});
	};

	const onData = (id: number, c: Connection, payload: Uint8Array): void => {
		c.unwritten += payload.length;
		if (c.unwritten + c.owed > MUX_LIMITS.window) {
			broken("more data than its window");
			return;
		}
		if (c.gotEnd) {
			broken("data after the end");
			return;
		}
		c.socket.write(payload, () => {
			c.unwritten -= payload.length;
			c.owed += payload.length;
			if (live.get(id) !== c || c.gotEnd) return;
			if (c.unwritten > 0 && c.owed < MUX_LIMITS.window / 4) return;
			const { owed } = c;
			c.owed = 0;
			o.send(creditFrame(id, owed));
		});
	};

	const onOpen = (id: number): void => {
		if (o.dial === undefined) {
			broken("a connection this end does not take");
			return;
		}
		if (live.has(id)) {
			broken("a connection opened twice");
			return;
		}
		if (live.size >= MUX_LIMITS.connections) o.send(muxFrame("reset", id));
		else carry(id, o.dial());
	};

	const onCredit = (id: number, c: Connection, payload: Uint8Array): void => {
		const bytes = payload.length === 4 ? new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0) : 0;
		if (bytes === 0 || c.credit + bytes > MUX_LIMITS.window) {
			broken("credit for more than was sent");
			return;
		}
		c.credit += bytes;
		pump(id, c);
	};

	const onConnection: Record<
		Exclude<FrameType, "message" | "open">,
		(id: number, c: Connection, payload: Uint8Array) => void
	> = {
		data: onData,
		credit: onCredit,
		reset: drop,
		end: (id, c) => {
			c.gotEnd = true;
			c.socket.end();
			settle(id, c);
		},
	};

	const onFrame = ({ type, id, payload }: Frame): void => {
		if (stopped) return;
		if (type === "message") o.onMessage?.(parseMessage(payload));
		else if (type === "open") onOpen(id);
		else {
			const c = live.get(id);
			// undefined: closed here while this was on its way
			if (c !== undefined) onConnection[type](id, c, payload);
		}
	};
	const read = frameReader(onFrame);

	return {
		feed: (chunk) => {
			if (stopped) return;
			const why = read(chunk);
			if (why !== undefined) broken(why);
		},
		accept: (socket) => {
			if (stopped || live.size >= MUX_LIMITS.connections) return void socket.destroy();
			const id = nextId++;
			o.send(muxFrame("open", id));
			carry(id, socket);
		},
		say: (message) => o.send(muxFrame("message", 0, new TextEncoder().encode(JSON.stringify(message)))),
		stop,
		size: () => live.size,
	};
}
