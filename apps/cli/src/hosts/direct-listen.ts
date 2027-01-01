import type { Channel, ChannelTable } from "./channels";
import { bunListen, type DirectRequest, type DirectSocket, type Listen, type Listening } from "./direct-server";
import { pacer } from "./relay-flow";
import {
	decodeControl,
	decodeData,
	encodeControl,
	encodeData,
	type RelayControl,
	type RelayDirect,
	type RelayErrorCode,
	type RelayOwner,
	type RelayPolicy,
	STREAM,
} from "./relay-protocol";
import { commandWord } from "./relay-word";
import { DIRECT_PORT_ENV, isTailnetIp, STREAM_TAILNET_ENV, type TailnetLookup } from "./tailscale";

/**
 * The runner's own door on its tailnet, open only while the relay's policy says `network: "tailnet"`. A laptop
 * connects to `ws://<tailnet ip>:<port>/v1/direct` with a `wdt_` ticket and speaks the relay's dial protocol. The
 * relay still decides: its ticket goes up the uplink (`direct-check`) and nothing runs before `direct-grant`. The
 * door belongs to one uplink connection and closes with it, so a member who was removed never outlives the relay's
 * say. Never log the ticket, the address or a frame.
 */

export const DIRECT_PATH = "/v1/direct";

const BEARER_TICKET = /^Bearer (wdt_[A-Za-z0-9_-]{43})$/;
const POLL_MS = 30_000;
/** for the laptop's `open`, then again for the relay's answer */
const STEP_DEADLINE_MS = 10_000;
/** sockets that no grant covers yet */
const MAX_WAITING = 64;
const MAX_WAITING_PER_PEER = 16;
const MINUTE_MS = 60_000;
/** the relay takes this many a minute from one runner … */
const MAX_CHECKS_PER_MINUTE = 600;
/** … and one tailnet device never spends more than half of them */
const MAX_CHECKS_PER_PEER = 300;
/** stdin the command has not read: the laptop is told to wait above the first, to go on below the second */
const STDIN_HIGH_BYTES = 1024 * 1024;
const STDIN_LOW_BYTES = 256 * 1024;
/** a laptop that keeps sending past `flow send: false` is cut here */
const STDIN_MAX_BYTES = 16 * 1024 * 1024;

const END_MESSAGES: Record<RelayErrorCode, string> = {
	HOST_AUTH: "the runner's relay did not accept this sign-in",
	HOST_ACCESS_REMOVED: "your access to this runner was removed",
	HOST_PAUSED: "this runner is paused",
	HOST_UNKNOWN: "this runner is not known to the relay",
	HOST_OFFLINE: "this runner is offline",
	HOST_EXPIRED: "this runner's session ended",
	HOST_DIRECT_ONLY: "this runner only accepts connections over Tailscale",
	RELAY: "the runner cannot take this connection now, try again shortly",
};

/** What `host doctor` reads back about the door. */
export type DirectState = { listening: boolean; port: number; problem: "tailscale-down" | "cannot-listen" | null };

export type DirectOptions = {
	port: number;
	lookup: () => Promise<TailnetLookup>;
	listen?: Listen;
	onState?: (state: DirectState) => void;
	now?: () => number;
};

export type DirectDeps = DirectOptions & {
	table: ChannelTable;
	/** up the uplink */
	control: (frame: RelayDirect) => void;
	schedule: (fn: () => void, ms: number) => () => void;
	log?: (line: string) => void;
};

export type Direct = {
	/** the uplink's `hello` went out: report the address, and keep it current */
	start: () => void;
	policy: (policy: RelayPolicy) => void;
	frame: (frame: RelayDirect) => void;
	/**
	 * Look the address up now, not at the next poll; resolves once the door and the relay have what it found. False when
	 * Tailscale did not answer and laptops need the address: the one known before still stands.
	 */
	check: () => Promise<boolean>;
	/** the uplink is gone: every dial ends and the door closes */
	close: () => void;
};

type Phase = "opening" | "checking" | "running" | "over";

type Dial = {
	readonly id: number;
	readonly peer: string;
	readonly ticket: string;
	readonly socket: DirectSocket;
	phase: Phase;
	cancelDeadline: () => void;
	cmd: readonly string[];
	/** stdin that came before the grant */
	early: Uint8Array[];
	eof: boolean;
	/** the laptop said `flow send: false` */
	held: boolean;
	/** stdin bytes the command has not taken */
	unread: number;
	/** the laptop was told to wait */
	paused: boolean;
	channel: Channel | undefined;
	startedAt: number;
	bytesToHost: number;
	bytesToLaptop: number;
};

export function createDirect(o: DirectDeps): Direct {
	const { table, control } = o;
	const now = o.now ?? Date.now;
	const listen = o.listen ?? bunListen;
	const dials = new Map<number, Dial>();
	let nextId = 1;
	let closed = false;
	let network: "any" | "tailnet" = "any";
	/** undefined until the first lookup answered */
	let ip: string | null | undefined;
	let door: { ip: string; listening: Listening } | undefined;
	let reported: string | null | undefined;
	let state: DirectState | undefined;
	let cancelPoll = () => {};
	let looking: Promise<boolean> | undefined;
	const checks = { since: 0, total: 0, byPeer: new Map<string, number>() };

	const tell = (dial: Dial, frame: RelayControl) => {
		if (dial.phase !== "over") dial.socket.send(encodeControl(frame));
	};

	/** Over, once: a granted dial is reported to the relay exactly one time. */
	const finish = (dial: Dial, exitCode: number | null) => {
		if (dial.phase === "over") return;
		const granted = dial.phase === "running";
		dial.phase = "over";
		dial.cancelDeadline();
		dial.early = [];
		dials.delete(dial.id);
		if (exitCode === null) dial.channel?.end();
		if (!granted) return;
		control({
			t: "direct-closed",
			id: dial.id,
			durationMs: Math.max(0, Math.round(now() - dial.startedAt)),
			bytesToHost: dial.bytesToHost,
			bytesToLaptop: dial.bytesToLaptop,
			exitCode,
		});
	};

	const fail = (dial: Dial, code: RelayErrorCode, message = END_MESSAGES[code]) => {
		if (dial.phase === "over") return;
		tell(dial, { t: "error", code, message });
		finish(dial, null);
		dial.socket.close(1000, "ended");
	};

	const exit = (dial: Dial, code: number) => {
		if (dial.phase === "over") return;
		tell(dial, { t: "exit", code });
		finish(dial, code);
		dial.socket.close(1000, "done");
	};

	const deadline = (dial: Dial) => {
		dial.cancelDeadline();
		dial.cancelDeadline = o.schedule(() => fail(dial, "RELAY"), STEP_DEADLINE_MS);
	};

	const mayCheck = (peer: string): boolean => {
		if (now() - checks.since >= MINUTE_MS) {
			checks.since = now();
			checks.total = 0;
			checks.byPeer.clear();
		}
		const mine = checks.byPeer.get(peer) ?? 0;
		if (checks.total >= MAX_CHECKS_PER_MINUTE || mine >= MAX_CHECKS_PER_PEER) return false;
		checks.total += 1;
		checks.byPeer.set(peer, mine + 1);
		return true;
	};

	const pause = (dial: Dial, paused: boolean) => {
		if (dial.paused === paused) return;
		dial.paused = paused;
		tell(dial, { t: "flow", send: !paused });
	};

	const onOpen = (dial: Dial, cmd: readonly string[]) => {
		if (dial.phase !== "opening") return;
		if (!mayCheck(dial.peer)) {
			fail(dial, "RELAY");
			return;
		}
		dial.phase = "checking";
		dial.cmd = cmd;
		deadline(dial);
		pause(dial, true);
		control({ t: "direct-check", id: dial.id, ticket: dial.ticket, word: commandWord(cmd) });
	};

	const feed = (dial: Dial, channel: Channel, bytes: Uint8Array) => {
		void Promise.resolve(channel.write(bytes)).then(() => {
			dial.unread -= bytes.byteLength;
			if (dial.unread <= STDIN_LOW_BYTES) pause(dial, false);
		});
	};

	const onStdin = (dial: Dial, bytes: Uint8Array) => {
		if (dial.phase === "opening" || dial.phase === "over" || dial.eof) return;
		dial.unread += bytes.byteLength;
		dial.bytesToHost += bytes.byteLength;
		if (dial.unread > STDIN_MAX_BYTES) {
			fail(dial, "RELAY", "the runner's command does not read its input fast enough for this transfer");
			return;
		}
		// Bun may reuse the buffer it handed over once this returns
		const own = bytes.slice();
		if (dial.channel === undefined) dial.early.push(own);
		else feed(dial, dial.channel, own);
		if (dial.unread > STDIN_HIGH_BYTES) pause(dial, true);
	};

	const onLaptop = (dial: Dial, data: string | Uint8Array) => {
		if (typeof data !== "string") {
			const frame = decodeData(data);
			if (frame?.stream === STREAM.stdin) onStdin(dial, frame.payload);
			return;
		}
		const frame = decodeControl(data);
		if (frame?.t === "open") onOpen(dial, frame.cmd);
		else if (frame?.t === "eof") {
			dial.eof = true;
			dial.channel?.eof();
		} else if (frame?.t === "flow") {
			dial.held = !frame.send;
			dial.channel?.hold(dial.held);
		}
	};

	const run = (dial: Dial, owner: RelayOwner, tailnet: string) => {
		const refused = table.refusal(owner, dial.cmd);
		if (refused !== undefined) {
			const text = new TextEncoder().encode(`warden host uplink: ${refused}\n`);
			dial.socket.send(encodeData(STREAM.stderr, 0, text));
			exit(dial, 2);
			return;
		}
		try {
			const channel = table.start({
				owner,
				cmd: dial.cmd,
				env: { [STREAM_TAILNET_ENV]: tailnet },
				link: {
					ch: 0,
					send: (frame) => {
						if (dial.phase !== "running") return;
						dial.bytesToLaptop += decodeData(frame)?.payload.byteLength ?? 0;
						dial.socket.send(frame);
					},
					open: () => dial.phase === "running",
					backlog: dial.socket.backlog,
					pace: pacer(),
				},
				onExit: (code) => exit(dial, code),
			});
			dial.channel = channel;
			channel.hold(dial.held);
			for (const bytes of dial.early.splice(0)) feed(dial, channel, bytes);
			if (dial.eof) channel.eof();
			if (dial.unread <= STDIN_LOW_BYTES) pause(dial, false);
		} catch (e) {
			o.log?.(`a direct command did not start: ${e instanceof Error ? e.message : String(e)}`);
			exit(dial, 255);
		}
	};

	const onGrant = (id: number, owner: RelayOwner) => {
		const dial = dials.get(id);
		if (dial?.phase === "running") return;
		if (dial === undefined || dial.phase !== "checking" || door === undefined) {
			// its laptop left or the wait ran out: the relay counts it until it is told
			control({ t: "direct-closed", id, durationMs: 0, bytesToHost: 0, bytesToLaptop: 0, exitCode: null });
			return;
		}
		dial.cancelDeadline();
		dial.phase = "running";
		dial.startedAt = now();
		run(dial, owner, door.ip);
	};

	const admit = (request: DirectRequest): { refuse: number } | { ticket: string } => {
		if (!isTailnetIp(request.peer) || request.origin !== null) return { refuse: 403 };
		if (request.path !== DIRECT_PATH) return { refuse: 404 };
		const ticket = BEARER_TICKET.exec(request.authorization ?? "")?.[1];
		if (ticket === undefined) return { refuse: 401 };
		const waiting = [...dials.values()].filter((d) => d.phase !== "running");
		const mine = waiting.filter((d) => d.peer === request.peer);
		if (waiting.length >= MAX_WAITING || mine.length >= MAX_WAITING_PER_PEER) return { refuse: 429 };
		return { ticket };
	};

	const opened = (socket: DirectSocket, { peer, ticket }: { peer: string; ticket: string }) => {
		const dial: Dial = {
			id: nextId++,
			peer,
			ticket,
			socket,
			phase: "opening",
			cancelDeadline: () => {},
			cmd: [],
			early: [],
			eof: false,
			held: false,
			unread: 0,
			paused: false,
			channel: undefined,
			startedAt: now(),
			bytesToHost: 0,
			bytesToLaptop: 0,
		};
		dials.set(dial.id, dial);
		if (door === undefined) fail(dial, "RELAY");
		else deadline(dial);
		return { message: (data: string | Uint8Array) => onLaptop(dial, data), close: () => finish(dial, null) };
	};

	const shut = () => {
		if (door === undefined) return;
		const { listening } = door;
		door = undefined;
		for (const dial of [...dials.values()]) fail(dial, "RELAY");
		listening.stop();
	};

	const setState = (next: DirectState) => {
		if (state?.listening === next.listening && state.problem === next.problem) return;
		state = next;
		o.onState?.(next);
	};

	/** false = it cannot bind; the next poll tries again */
	const openDoor = (on: string): boolean => {
		try {
			door = { ip: on, listening: listen({ hostname: on, port: o.port, admit, opened }) };
			o.log?.(`listening on the tailnet, port ${o.port}`);
			return true;
		} catch {
			if (state?.problem !== "cannot-listen") {
				o.log?.(`cannot listen on the tailnet, port ${o.port}: is it in use? (${DIRECT_PORT_ENV})`);
			}
			return false;
		}
	};

	const noteState = (refused: boolean) => {
		const down = ip === null ? "tailscale-down" : null;
		setState({ listening: door !== undefined, port: o.port, problem: refused ? "cannot-listen" : down });
	};

	const report = (addr: string | null) => {
		if (addr === reported) return;
		reported = addr;
		control({ t: "direct-ready", addr });
	};

	/** Make the door match the policy and the address, and tell the relay where it is. */
	const apply = () => {
		if (closed || ip === undefined) return;
		const wanted = network === "tailnet" ? ip : null;
		if (door !== undefined && door.ip !== wanted) shut();
		const refused = wanted !== null && door === undefined && !openDoor(wanted);
		noteState(refused);
		report(ip === null || refused ? null : `${ip}:${o.port}`);
	};
	/** What the lookup finds, acted on; false when it found nothing out. One at a time: a check that comes during a poll takes that poll's answer. */
	const look = (): Promise<boolean> => {
		looking ??= lookOnce().finally(() => {
			looking = undefined;
		});
		return looking;
	};
	const lookOnce = async (): Promise<boolean> => {
		const found = await o.lookup().catch((): TailnetLookup => ({ kind: "unknown" }));
		if (closed) return false;
		if (found.kind === "up") ip = found.ip;
		else if (found.kind !== "unknown") ip = null;
		else ip ??= null;
		apply();
		return found.kind !== "unknown";
	};
	const poll = async () => {
		await look();
		if (!closed) cancelPoll = o.schedule(() => void poll(), POLL_MS);
	};

	return {
		start: () => void poll(),
		check: async () => (await look()) || network !== "tailnet",
		policy: (policy) => {
			network = policy.network ?? "any";
			apply();
		},
		frame: (frame) => {
			if (frame.t === "direct-grant") {
				onGrant(frame.id, frame.owner);
				return;
			}
			if (frame.t !== "direct-deny" && frame.t !== "direct-end") return;
			const dial = dials.get(frame.id);
			if (dial !== undefined) fail(dial, frame.code, frame.t === "direct-deny" ? frame.message : undefined);
		},
		close: () => {
			closed = true;
			cancelPoll();
			shut();
			setState({ listening: false, port: o.port, problem: null });
		},
	};
}
