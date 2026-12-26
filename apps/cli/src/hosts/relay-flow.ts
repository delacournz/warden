/**
 * The sending side of the relay's flow control. A relay cannot stop reading a socket, so it says `flow send: false`
 * and the sender waits; a sender also keeps its own unsent bytes low, so little is in flight when that frame arrives.
 */

/** a sender waits while its own socket has more than this unsent: one frame is at most this big */
export const SEND_BACKLOG_MAX_BYTES = 1024 * 1024;

/** neither the relay's release nor Bun's client socket has a callback to wait on */
const POLL_MS = 10;

export type Sleep = (ms: number) => Promise<unknown>;

export type SendState = {
	/** false once the socket or the channel is gone: the wait ends */
	alive: () => boolean;
	/** the relay said `send: false` */
	held: () => boolean;
	/** the sending socket's `bufferedAmount` */
	backlog: () => number;
};

/** whether a data frame must wait now */
export function isBlocked(state: SendState): boolean {
	return state.alive() && (state.held() || state.backlog() > SEND_BACKLOG_MAX_BYTES);
}

/**
 * One timer turn of the event loop, in which what the socket has received is dispatched. A timer, not `setImmediate`:
 * on a busy machine that left several times more in flight after a `send: false`. It caps a sender at one frame per
 * timer tick, far above what a network carries.
 */
const takeTurn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Wait until a data frame may be sent; false = never (the socket or channel ended). Takes a turn first: a source that
 * is already in memory resolves in microtasks, and a `flow send: false` would wait behind megabytes of them.
 */
export async function clearToSend(state: SendState, sleep: Sleep): Promise<boolean> {
	await takeTurn();
	while (isBlocked(state)) await sleep(POLL_MS);
	return state.alive();
}
