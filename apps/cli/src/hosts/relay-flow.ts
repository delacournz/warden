/**
 * The sending side of the relay's flow control. A relay cannot stop reading a socket, so it says `flow send: false`
 * and the sender waits; a sender also keeps its own unsent bytes low, so little is in flight when that frame arrives.
 */

/**
 * The most a socket is ever given to write at once: a data frame is at most this big, and waits while it and what the
 * socket still has unsent would be more. macOS takes a `send()` in 64 KiB pieces, and one that runs out of network
 * memory after the first piece fails with `ENOBUFS` as if it had taken nothing. Bun then sends the whole of it again,
 * and the bytes that went twice break the WebSocket's framing (1002). A write this small is one piece, unless only part
 * of it fits and room for the rest comes free during the call: that can still fail so, but seldom. Under 64 KiB because
 * the WebSocket header, TLS and a TLS record left over from the last write are added to it.
 */
export const SEND_MAX_BYTES = 40 * 1024;

/** neither the relay's release nor Bun's client socket has a callback to wait on */
const POLL_MS = 10;
/** the socket's own backlog is at most one write, which goes quickly: a slower look would leave the line idle */
const DRAIN_POLL_MS = 1;

export type Sleep = (ms: number) => Promise<unknown>;

export type SendState = {
	/** false once the socket or the channel is gone: the wait ends */
	alive: () => boolean;
	/** the relay said `send: false` */
	held: () => boolean;
	/** the sending socket's `bufferedAmount` */
	backlog: () => number;
};

/** whether `bytes` more must wait for what a socket has `unsent`; a socket with nothing unsent takes any frame */
export function overOneWrite(unsent: number, bytes: number): boolean {
	return unsent > 0 && unsent + bytes > SEND_MAX_BYTES;
}

/** whether a data frame of `bytes` must wait now */
export function isBlocked(state: SendState, bytes = SEND_MAX_BYTES): boolean {
	return state.alive() && (state.held() || overOneWrite(state.backlog(), bytes));
}

/** a sender whose source never waits takes a turn after this much */
const TURN_EVERY_BYTES = 1024 * 1024;

/**
 * One timer turn of the event loop, in which what the socket has received is dispatched. A timer, not `setImmediate`:
 * on a busy machine that left several times more in flight after a `send: false`.
 */
const takeTurn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** To be awaited before each data frame, with its size. */
export type Pace = (bytes: number) => Promise<void>;

/**
 * One per socket. A source that is already in memory resolves in microtasks, and a `flow send: false` would wait
 * behind megabytes of them: this takes a turn before the frame that would pass `TURN_EVERY_BYTES` since the last one.
 * By bytes and not by frame: a source handing over 16 KiB at a time would else spend most of its time waiting.
 */
export function pacer(turn: () => Promise<void> = takeTurn): Pace {
	let since = 0;
	return async (bytes) => {
		if (since + bytes > TURN_EVERY_BYTES) {
			since = 0;
			await turn();
		}
		since += bytes;
	};
}

/**
 * Send `frame` once it may go; false = never (the socket or channel ended). The last look and the send are one step:
 * the channels of a runner share its socket, and those let go together would else each add a frame to it.
 */
export async function sendWhenClear(
	state: SendState,
	frame: Uint8Array,
	send: (frame: Uint8Array) => void,
	sleep: Sleep
): Promise<boolean> {
	while (isBlocked(state, frame.byteLength)) await sleep(state.held() ? POLL_MS : DRAIN_POLL_MS);
	if (!state.alive()) return false;
	send(frame);
	return true;
}
