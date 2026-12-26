import type { DirectTicket } from "../remote/api.types";
import type { TicketSource } from "./direct-tickets";
import {
	type Attempt,
	type DialEnd,
	dialOnce,
	RELAY_FAILED,
	type RelayFailure,
	type SocketDial,
	type StdinFeed,
} from "./relay-dial";
import { isTailnetAddr } from "./relay-protocol";
import type { TailnetLookup } from "./tailscale";

/**
 * Laptop side of a Tailscale-only runner: the relay's dial protocol, spoken to the runner itself at its tailnet
 * address with a `wdt_` ticket. The login session never goes there, and the relay is never tried in its place: only
 * warden's API saying the runner is no longer Tailscale only sends a dial back to it.
 */

const DIRECT_PATH = "/v1/direct";
const SCHEME = "ws://";
/** an access rule that blocks the port drops the packets, so nothing ever answers */
const OPEN_TIMEOUT_MS = 10_000;
/** as often as the ssh route asks */
const PING_MS = 15_000;
/** longer than a runner's first redial of its relay, during which its door is shut */
const SETTLE_MS = 3_000;

export type DirectDialOptions = Pick<SocketDial, "cmd" | "out" | "err" | "connect" | "sleep"> & {
	tickets: TicketSource;
	/** this computer's own tailnet address */
	lookup: () => Promise<TailnetLookup>;
	openTimeoutMs?: number;
	/** test seam: the time between pings */
	pingMs?: number;
	/** test seam: the wait before the one more try */
	settle?: (ms: number) => Promise<unknown>;
};

type Done = Extract<Attempt, { kind: "done" }>;

export type DirectEnd = ({ kind: "ended" } & DialEnd) | { kind: "not-direct" };

/** `ws://<tailnet ip>:<port>` and nothing else: anything more could take the ticket somewhere else. */
export function directTarget(directUrl: string): { url: string; port: number } | undefined {
	const addr = directUrl.slice(SCHEME.length);
	if (!directUrl.startsWith(SCHEME) || !isTailnetAddr(addr)) return undefined;
	return { url: `${SCHEME}${addr}${DIRECT_PATH}`, port: Number(addr.split(":")[1]) };
}

const failed = (failure: RelayFailure): DirectEnd => ({
	kind: "ended",
	code: RELAY_FAILED,
	failure,
	untouched: true,
});

type Next = { kind: "again" } | DirectEnd;
const again: Next = { kind: "again" };

/** The tries of one command: what was learned from the last one decides whether there is another. */
class DirectDialer {
	private kept: DirectTicket | undefined;
	private settled = false;
	private onTailnet = false;
	/** where a dial got no answer at all: asking the same place again only waits again */
	private silent: string | undefined;

	constructor(
		private readonly o: DirectDialOptions,
		private readonly stdin: StdinFeed
	) {
		this.kept = o.tickets.cached();
	}

	async run(): Promise<DirectEnd> {
		for (;;) {
			const next = await this.step();
			if (next.kind !== "again") return next;
		}
	}

	private async step(): Promise<Next> {
		const { kept } = this;
		this.kept = undefined;
		if (kept !== undefined) return this.dial(kept, false);
		const minted = await this.o.tickets.mint();
		switch (minted.kind) {
			case "ticket":
				return this.dial(minted.ticket, true);
			case "not-direct":
				return minted;
			case "unavailable":
				return (await this.settle()) ? again : failed(minted.failure);
			case "failed":
				return failed(minted.failure);
		}
	}

	private async dial(ticket: DirectTicket, fresh: boolean): Promise<Next> {
		const { o } = this;
		const target = directTarget(ticket.directUrl);
		if (target === undefined) {
			o.tickets.drop();
			return failed({ kind: "bad-direct-url" });
		}
		if (target.url === this.silent) return failed({ kind: "tailnet-unreachable", port: target.port });
		// with Tailscale off, this address range can belong to the internet provider: look before the ticket is sent
		this.onTailnet ||= (await o.lookup()).kind === "up";
		if (!this.onTailnet) return failed({ kind: "tailnet-down" });
		const attempt = await dialOnce(
			{
				url: target.url,
				headers: { Authorization: `Bearer ${ticket.ticket}` },
				cmd: o.cmd,
				out: o.out,
				err: o.err,
				...(o.connect ? { connect: o.connect } : {}),
				...(o.sleep ? { sleep: o.sleep } : {}),
				direct: { openTimeoutMs: o.openTimeoutMs ?? OPEN_TIMEOUT_MS, pingMs: o.pingMs ?? PING_MS },
			},
			this.stdin
		);
		if (attempt.kind === "done") return this.ended(attempt, ticket, fresh);
		// a kept ticket may name an old address, or a runner back on the relay: a new one says
		o.tickets.drop();
		const timedOut = attempt.kind === "unopened" && attempt.timedOut;
		if (timedOut) this.silent = target.url;
		if (!fresh || (!timedOut && (await this.settle()))) return again;
		return failed({ kind: "tailnet-unreachable", port: target.port });
	}

	private async ended(attempt: Done, ticket: DirectTicket, fresh: boolean): Promise<Next> {
		const end: DirectEnd = {
			kind: "ended",
			code: attempt.code,
			untouched: attempt.untouched,
			...(attempt.failure !== undefined ? { failure: attempt.failure } : {}),
		};
		if (attempt.failure === undefined) return end;
		const refused = attempt.error !== undefined && attempt.error !== "RELAY";
		if (refused) this.o.tickets.drop();
		if (!attempt.untouched) return end;
		if (attempt.error === "HOST_AUTH") {
			// warden's API just took the session for a fresh ticket, so it has not expired
			const message = "the relay did not accept this connection: try again";
			return fresh ? failed({ kind: "runner", message }) : again;
		}
		if (refused || !(await this.settle())) return end;
		this.kept = ticket;
		return again;
	}

	/** One pause for the whole command; false = it was had already. */
	private async settle(): Promise<boolean> {
		if (this.settled) return false;
		this.settled = true;
		await (this.o.settle ?? Bun.sleep)(SETTLE_MS);
		return true;
	}
}

export function dialDirect(o: DirectDialOptions, stdin: StdinFeed): Promise<DirectEnd> {
	return new DirectDialer(o, stdin).run();
}

/**
 * One command on a runner, the way it was last reached. When that has changed, the other way is taken once, and only
 * while nothing was sent or printed; `learned` keeps what was found for the next command.
 */
export async function dialRunner(o: {
	network: "any" | "tailnet";
	relay: () => Promise<DialEnd>;
	direct: () => Promise<DirectEnd>;
	learned: (network: "tailnet" | undefined) => void;
}): Promise<DialEnd> {
	if (o.network === "tailnet") {
		const end = await o.direct();
		if (end.kind === "ended") return end;
		o.learned(undefined);
		return o.relay();
	}
	const relayed = await o.relay();
	if (relayed.failure?.kind !== "direct-only") return relayed;
	o.learned("tailnet");
	if (!relayed.untouched) return relayed;
	const end = await o.direct();
	if (end.kind === "ended") return end;
	o.learned(undefined);
	return relayed;
}
