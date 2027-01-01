import { createServer, type Server } from "node:net";
import type { CommandContext } from "../context";
import { PEER_PING_MS, PEER_PINGS_MISSED_MAX } from "./forward";
import { createPortMux, MUX_VERSION } from "./port-mux";
import { metroAnswers, portRefusal, TUNNEL_BEAT_MS, TUNNEL_READY_TIMEOUT_MS, waitReady } from "./tunnel-serve";

/**
 * Host side of `warden dev --host` on a runner reached through the relay or over Tailscale, where no sshd opens the
 * port: `__host-forward` listens on the host's loopback and carries each connection to the laptop's Metro over its own
 * stdin and stdout (`port-mux.ts`). What a grant's `permitlisten` holds ssh to is checked here: loopback only, a port
 * in {@link FORWARD_PORTS}, and one the caller leases. The listener and the lease go when the laptop does.
 */

/** the ports a host leases for a forwarded Metro: what `warden host grant` lets `ssh -R` listen on */
export const FORWARD_PORTS = { from: 8091, to: 8122 } as const;

export type ForwardServeDeps = {
	stdin: ReadableStream<Uint8Array>;
	write: (frame: Uint8Array) => void;
	/** SIGTERM: how a runner ends the command of a laptop that is gone */
	onSignal: (fn: () => void) => () => void;
	/** whether Metro answers on 127.0.0.1:`port` */
	probe?: (port: number) => Promise<boolean>;
	readyTimeoutMs?: number;
	beatMs?: number;
	pingMs?: number;
};

function listen(server: Server, port: number): Promise<string | undefined> {
	return new Promise((resolve) => {
		server.once("error", (error) => resolve(error.message));
		server.listen({ port, host: "127.0.0.1", exclusive: true }, () => resolve(undefined));
	});
}

/** `__host-forward --port <p> --lease <id>`: 0 once the laptop hangs up, 1 for anything else. */
export async function serveForward(
	ctx: CommandContext,
	{ port, leaseId }: { port: number; leaseId: string },
	deps: ForwardServeDeps
): Promise<number> {
	let end: (code: number) => void = () => {};
	const ended = new Promise<number>((resolve) => {
		end = resolve;
	});
	let quiet = 0;
	const mux = createPortMux({ send: deps.write, onBroken: () => end(1) });
	const fail = (message: string): number => {
		mux.say({ t: "failed", message });
		return 1;
	};
	const inRange = port >= FORWARD_PORTS.from && port <= FORWARD_PORTS.to;
	const refused = inRange
		? portRefusal(ctx, leaseId, port)
		: `port ${port} is not one Metro is forwarded on (${FORWARD_PORTS.from} to ${FORWARD_PORTS.to})`;
	if (refused !== undefined) return fail(refused);

	const store = ctx.store();
	const server = createServer({ allowHalfOpen: true }, mux.accept);
	const offs = [deps.onSignal(() => end(0))];
	const every = (ms: number, fn: () => void) => {
		const timer = setInterval(fn, ms);
		offs.push(() => clearInterval(timer));
	};
	const readStdin = async (): Promise<void> => {
		for await (const chunk of deps.stdin) {
			quiet = 0;
			mux.feed(chunk);
		}
		end(0);
	};
	try {
		const taken = await listen(server, port);
		if (taken !== undefined) return fail(`port ${port} could not be opened there: ${taken}`);
		readStdin().catch(() => end(1));
		every(deps.beatMs ?? TUNNEL_BEAT_MS, () => store.heartbeat([leaseId], ctx.now()));
		every(deps.pingMs ?? PEER_PING_MS, () => {
			if (quiet++ >= PEER_PINGS_MISSED_MAX) end(1);
			else mux.say({ t: "ping" });
		});
		const ready = await Promise.race([
			waitReady(
				ctx,
				port,
				deps.probe ?? metroAnswers,
				(ms) => Bun.sleep(ms),
				deps.readyTimeoutMs ?? TUNNEL_READY_TIMEOUT_MS
			),
			ended,
		]);
		if (typeof ready === "number") return ready;
		if (!ready) return fail(`no Metro on 127.0.0.1:${port} through the forward (is it running on the laptop?)`);
		mux.say({ t: "ready", v: MUX_VERSION, port });
		return await ended;
	} finally {
		for (const off of offs) off();
		server.close();
		mux.stop();
		store.deleteLeases([leaseId]);
	}
}
