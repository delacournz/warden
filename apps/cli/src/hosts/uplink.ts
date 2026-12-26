import { hostOwnerEnv } from "@delacour/warden-core/hosts/registry";
import { hostOwnerFromRelay, sameRelayOwner } from "@delacour/warden-core/types";
import { relayChannelEnv } from "../commands/host-serve";
import { selfCommand } from "../self-command";
import { clearToSend, isBlocked, pacer, type SendState, type Sleep } from "./relay-flow";
import {
	dataFrames,
	decodeControl,
	decodeData,
	encodeControl,
	encodeData,
	HOST_CAPS,
	RELAY_CLOSE,
	RELAY_LIMITS,
	RELAY_PROTO,
	type RelayCloseCode,
	type RelayControl,
	type RelayOwner,
	type RelayPolicy,
	type RelayStat,
	STREAM,
	type Stream,
} from "./relay-protocol";
import { shellQuote } from "./ssh";
import { nextStatDelayMs } from "./stat";

/**
 * Host side of a relayed runner: `warden host uplink` keeps one outbound WebSocket to the relay named in the
 * enrollment (`<relayUrl>/v1/hosts/uplink`, Bearer = the host credential). It says `hello` (protocol v2), sends a
 * `stat` every 15 s ± 20 %, hands each `policy` to its owner to store, and runs each channel the relay opens as
 * `__host-serve --relay-owner <owner>` with the channel's command line in `SSH_ORIGINAL_COMMAND`, so the allowlist,
 * the owner rules and the TTL leases are the ssh path's, unchanged.
 *
 * Whatever a dialer sends, the uplink stays up: an `open` from another org, over a size or count cap, or one whose
 * spawn throws gets a refusal on that channel only; each channel runs in its own process group, killed whole when
 * the channel ends or the socket drops. A dropped uplink is redialled with backoff; the channels it carried end
 * (their host leases lapse on TTL).
 */

export type ChannelProc = {
	/** stdin bytes; dropped (never thrown) once stdin is closed or the process is gone */
	write: (chunk: Uint8Array) => void;
	/** close stdin; a second call is a no-op */
	end: () => void;
	/** kill the channel's whole process group */
	kill: () => void;
	stdout: ReadableStream<Uint8Array>;
	stderr: ReadableStream<Uint8Array>;
	exited: Promise<number>;
};

export type ChannelSpawn = (argv: readonly string[], env: Record<string, string | undefined>) => ChannelProc;

/** after SIGTERM, a group still alive this long gets SIGKILL */
const KILL_GRACE_MS = 5_000;

function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
	try {
		process.kill(-pid, signal);
		return true;
	} catch {
		// ESRCH: the group is gone already
		return false;
	}
}

/** A real channel: its own process group (`detached`), so a kill reaches every process the command started. */
export const bunChannel: ChannelSpawn = (argv, env) => {
	const proc = Bun.spawn([...argv], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env, detached: true });
	let stdinOpen = true;
	return {
		write: (chunk) => {
			if (!stdinOpen) return;
			try {
				void Promise.resolve(proc.stdin.write(chunk)).catch(() => undefined);
			} catch {
				stdinOpen = false;
			}
		},
		end: () => {
			if (!stdinOpen) return;
			stdinOpen = false;
			try {
				void Promise.resolve(proc.stdin.end()).catch(() => undefined);
			} catch {
				// already closed
			}
		},
		kill: () => {
			if (!signalGroup(proc.pid, "SIGTERM")) return;
			setTimeout(() => signalGroup(proc.pid, "SIGKILL"), KILL_GRACE_MS).unref();
		},
		stdout: proc.stdout,
		stderr: proc.stderr,
		exited: proc.exited,
	};
};

/** The transport the uplink needs from a WebSocket: send (dropped once closed), close, and three events. */
export type UplinkSocket = {
	send: (frame: string | Uint8Array) => void;
	/** bytes `send` has taken that are not on the wire yet */
	bufferedAmount: () => number;
	close: (code: number, reason: string) => void;
	on: (handlers: {
		open: () => void;
		message: (data: string | Uint8Array) => void;
		close: (code: number) => void;
	}) => void;
};

export type Connect = (url: string, headers: Record<string, string>) => UplinkSocket;

/** Bun's WebSocket as an {@link UplinkSocket}. */
export const webSocketConnect: Connect = (url, headers) => {
	const ws = new WebSocket(url, { headers });
	ws.binaryType = "arraybuffer";
	return {
		send: (frame) => {
			if (ws.readyState === WebSocket.OPEN) ws.send(frame);
		},
		bufferedAmount: () => ws.bufferedAmount,
		close: (code, reason) => ws.close(code, reason),
		on: (h) => {
			ws.onopen = () => h.open();
			ws.onmessage = (event: MessageEvent) => {
				if (typeof event.data === "string") h.message(event.data);
				else if (event.data instanceof ArrayBuffer) h.message(new Uint8Array(event.data));
			};
			ws.onclose = (event: CloseEvent) => h.close(event.code);
		},
	};
};

/** Run `fn` after `ms`; returns a cancel. */
export type Schedule = (fn: () => void, ms: number) => () => void;

const realSchedule: Schedule = (fn, ms) => {
	const timer = setTimeout(fn, ms);
	return () => clearTimeout(timer);
};

export type UplinkOptions = {
	/** the enrollment's relay base (`wss://…`, validated) */
	relayUrl: string;
	hostToken: string;
	/** the enrollment's org: every `open` must carry exactly this `owner.org` */
	organizationId: string;
	env: Record<string, string | undefined>;
	/** what `hello` says about this host */
	hello: { version: string; os: string; arch: string };
	/** the warden argv each channel runs (default: this one) */
	self?: readonly string[];
	spawn?: ChannelSpawn;
	connect?: Connect;
	/** builds one `stat`; a throw or rejection skips that beat */
	stat?: () => Promise<RelayStat>;
	onStatSent?: () => void;
	/** a `policy` the codec accepted (an invalid one never reaches here) */
	onPolicy?: (policy: RelayPolicy) => void;
	schedule?: Schedule;
	/** `Math.random`-like: stat jitter and redial jitter */
	random?: () => number;
	log?: (line: string) => void;
	/** after a channel's leader exits, how long its output may drain (default {@link DRAIN_GRACE_MS}) */
	drainGraceMs?: number;
	/** the poll while a channel's output waits for leave to be sent (default `Bun.sleep`) */
	poll?: Sleep;
	/** aborting closes the uplink (1000) and ends its channels */
	signal?: AbortSignal;
};

export function uplinkUrl(relayUrl: string): string {
	return `${relayUrl.replace(/\/+$/, "")}/v1/hosts/uplink`;
}

/**
 * The channel's argv and env: the relay's owner as a flag (`hostOwnerEnv`, org kept), its command line where sshd
 * would put it, and the relay channel env ({@link relayChannelEnv}: capacity on) laid over last so nothing in the
 * uplink's own env can turn it off.
 */
export function channelCommand(
	self: readonly string[],
	env: Record<string, string | undefined>,
	owner: RelayOwner,
	cmd: readonly string[]
): { argv: string[]; env: Record<string, string | undefined> } {
	return {
		argv: [...self, "__host-serve", "--relay-owner", hostOwnerEnv(hostOwnerFromRelay(owner))],
		env: relayChannelEnv({ ...env, SSH_ORIGINAL_COMMAND: cmd.map(shellQuote).join(" ") }),
	};
}

/** Why an `open` is refused, in words about the caller's own request only (no other owner, path or count). */
export function openProblem(
	cmd: readonly string[],
	owner: RelayOwner | undefined,
	organizationId: string
): string | undefined {
	if (owner === undefined || !sameRelayOwner(hostOwnerFromRelay({ ...owner, org: organizationId }), owner)) {
		return "refused: your organization does not match this runner's";
	}
	const bytes = cmd.reduce((sum, word) => sum + Buffer.byteLength(word, "utf8"), 0);
	if (cmd.length > RELAY_LIMITS.maxCmdWords || bytes > RELAY_LIMITS.maxCmdBytes) {
		return `refused: command too long (at most ${RELAY_LIMITS.maxCmdWords} words, ${RELAY_LIMITS.maxCmdBytes} bytes)`;
	}
	return undefined;
}

/** after a channel's leader exits, how long its output may still drain before the readers are cut */
export const DRAIN_GRACE_MS = 2_000;

/** how much of the drain grace passes between looks at whether the channel is waiting to send */
const GRACE_STEP_MS = 50;

/** Resolves once `ms` of drain grace passed after `exited`; time the output could not be sent does not count. */
async function drainGrace(exited: Promise<unknown>, ms: number, blocked: () => boolean, sleep: Sleep): Promise<void> {
	await exited;
	for (let left = ms; left > 0; ) {
		const step = Math.min(left, GRACE_STEP_MS);
		await sleep(step);
		if (!blocked()) left -= step;
	}
}

/**
 * Forward a stream until it ends, `send` says the channel is gone, or `stop` settles (then the reader is cancelled,
 * whatever still holds the pipe). A `send` that waits stops the reading, so the command blocks on its pipe.
 */
async function pump(
	stream: ReadableStream<Uint8Array>,
	send: (chunk: Uint8Array) => Promise<boolean>,
	stop: Promise<void>
): Promise<void> {
	const reader = stream.getReader();
	const stopped = stop.then(() => ({ done: true as const, value: undefined }));
	try {
		for (;;) {
			const next = await Promise.race([reader.read(), stopped]);
			if (next.done || !(await send(next.value))) break;
		}
	} catch {
		// the stream broke with its process: nothing more to forward
	} finally {
		reader.cancel().catch(() => undefined);
	}
}

/** How one connection ended: the relay's close code, or a relay too old to talk to. */
export type UplinkEnd = { kind: "closed"; code: number } | { kind: "old-relay"; proto: number };

type Channel = {
	proc: ChannelProc;
	user: string;
	stdinOpen: boolean;
	/** the relay said `flow send: false`: its output waits */
	held: boolean;
	/** the relay ended it: nothing more is sent */
	ended: boolean;
};

/** a relay `hello` whose proto the codec refused because it is below ours */
function oldRelayProto(text: string): number | undefined {
	try {
		const raw: unknown = JSON.parse(text);
		if (typeof raw !== "object" || raw === null) return undefined;
		const t = Reflect.get(raw, "t");
		const proto = Reflect.get(raw, "proto");
		return t === "hello" && typeof proto === "number" && proto < RELAY_PROTO ? proto : undefined;
	} catch {
		return undefined;
	}
}

/** One uplink connection: hello, stats, policy and channels until it closes. */
export function serveUplink(o: UplinkOptions): Promise<UplinkEnd> {
	const channels = new Map<number, Channel>();
	/** one for the socket, which every channel shares */
	const pace = pacer();
	const self = o.self ?? selfCommand();
	const schedule = o.schedule ?? realSchedule;
	const random = o.random ?? Math.random;
	const socket = (o.connect ?? webSocketConnect)(uplinkUrl(o.relayUrl), { Authorization: `Bearer ${o.hostToken}` });
	let open = false;
	let ending: UplinkEnd | undefined;
	let cancelStat: (() => void) | undefined;
	const send = (frame: string | Uint8Array) => {
		if (open) socket.send(frame);
	};
	const control = (frame: RelayControl) => send(encodeControl(frame));
	const refuse = (ch: number, reason: string) => {
		send(encodeData(STREAM.stderr, ch, new TextEncoder().encode(`warden host uplink: ${reason}\n`)));
		control({ t: "exit", ch, code: 2 });
	};

	const beat = async () => {
		cancelStat = undefined;
		if (!open) return;
		try {
			if (o.stat) {
				const stat = await o.stat();
				if (!open) return;
				control(stat);
				o.onStatSent?.();
			}
		} catch (e) {
			o.log?.(`stat skipped: ${e instanceof Error ? e.message : String(e)}`);
		}
		if (open) cancelStat = schedule(() => void beat(), nextStatDelayMs(random));
	};

	const userChannels = (user: string) => [...channels.values()].filter((c) => c.user === user).length;

	const start = (ch: number, owner: RelayOwner, cmd: readonly string[]) => {
		const run = channelCommand(self, o.env, owner, cmd);
		let proc: ChannelProc;
		try {
			proc = (o.spawn ?? bunChannel)(run.argv, run.env);
		} catch (e) {
			channels.delete(ch);
			o.log?.(`channel ${ch} did not start: ${e instanceof Error ? e.message : String(e)}`);
			control({ t: "exit", ch, code: 255 });
			return;
		}
		const channel: Channel = { proc, user: owner.user, stdinOpen: true, held: false, ended: false };
		channels.set(ch, channel);
		const exited = proc.exited.then((code) => {
			// a process the command left behind (a served driver) must not hold the channel open
			proc.kill();
			return code;
		});
		const sending: SendState = {
			alive: () => open && !channel.ended,
			held: () => channel.held,
			backlog: () => socket.bufferedAmount(),
		};
		const sleep = o.poll ?? Bun.sleep;
		const grace = drainGrace(exited, o.drainGraceMs ?? DRAIN_GRACE_MS, () => isBlocked(sending), sleep);
		const forward = (stream: Stream) => async (chunk: Uint8Array) => {
			for (const frame of dataFrames(stream, ch, chunk)) {
				await pace(frame.byteLength);
				if (!(await clearToSend(sending, sleep))) return false;
				send(frame);
			}
			return true;
		};
		const out = pump(proc.stdout, forward(STREAM.stdout), grace);
		const err = pump(proc.stderr, forward(STREAM.stderr), grace);
		void Promise.all([exited, out, err]).then(([code]) => {
			// nothing is left to send: a channel told to wait after its last frame would never hear `send: true`
			channel.ended = true;
			if (channels.get(ch) === channel) channels.delete(ch);
			control({ t: "exit", ch, code });
		});
	};

	const onOpen = (ch: number | undefined, owner: RelayOwner | undefined, cmd: readonly string[]) => {
		if (ch === undefined) return;
		if (channels.has(ch)) {
			o.log?.(`open on live channel ${ch} dropped`);
			return;
		}
		const problem = openProblem(cmd, owner, o.organizationId);
		if (problem !== undefined || owner === undefined) {
			refuse(ch, problem ?? "refused");
			return;
		}
		if (channels.size >= RELAY_LIMITS.maxChannelsPerHost) {
			refuse(ch, "refused: this runner has no free channel now, try again shortly");
			return;
		}
		if (userChannels(owner.user) >= RELAY_LIMITS.maxChannelsPerUser) {
			refuse(ch, `refused: you have ${RELAY_LIMITS.maxChannelsPerUser} channels open on this runner already`);
			return;
		}
		start(ch, owner, cmd);
	};

	const kill = (channel: Channel) => {
		try {
			channel.proc.kill();
		} catch {
			// gone already
		}
	};

	const endStdin = (ch: number | undefined) => {
		const channel = ch === undefined ? undefined : channels.get(ch);
		if (channel === undefined || !channel.stdinOpen) return;
		channel.stdinOpen = false;
		try {
			channel.proc.end();
		} catch {
			// stdin already gone
		}
	};

	/** the relay ended this channel (caller gone, runner paused): its whole group goes */
	const endChannel = (ch: number | undefined) => {
		const channel = ch === undefined ? undefined : channels.get(ch);
		if (channel === undefined) return;
		channel.ended = true;
		kill(channel);
	};

	const flow = (ch: number | undefined, mayRun: boolean) => {
		const channel = ch === undefined ? undefined : channels.get(ch);
		if (channel !== undefined) channel.held = !mayRun;
	};

	const onControl = (frame: RelayControl) => {
		if (frame.t === "open") onOpen(frame.ch, frame.owner, frame.cmd);
		else if (frame.t === "eof") endStdin(frame.ch);
		else if (frame.t === "exit") endChannel(frame.ch);
		else if (frame.t === "flow") flow(frame.ch, frame.send);
		else if (frame.t === "policy") o.onPolicy?.(frame);
		else if (frame.t === "hello") o.log?.(`relay speaks protocol ${frame.proto}`);
	};

	const onText = (text: string) => {
		const frame = decodeControl(text);
		if (frame !== undefined) {
			onControl(frame);
			return;
		}
		const old = oldRelayProto(text);
		if (old !== undefined) {
			ending = { kind: "old-relay", proto: old };
			socket.close(1000, "relay protocol too old");
		}
	};

	const onBinary = (bytes: Uint8Array) => {
		const data = decodeData(bytes);
		if (data?.stream !== STREAM.stdin) return;
		const channel = channels.get(data.ch);
		if (channel === undefined || !channel.stdinOpen) return;
		try {
			channel.proc.write(data.payload);
		} catch {
			channel.stdinOpen = false;
		}
	};

	const onAbort = () => socket.close(1000, "stopped");
	o.signal?.addEventListener("abort", onAbort, { once: true });
	return new Promise((resolve) => {
		socket.on({
			open: () => {
				open = true;
				o.log?.(`uplink to ${new URL(o.relayUrl).host} open`);
				control({ t: "hello", proto: RELAY_PROTO, ...o.hello, caps: [...HOST_CAPS] });
				void beat();
			},
			message: (data) => {
				if (typeof data === "string") onText(data);
				else onBinary(data);
			},
			close: (code) => {
				open = false;
				cancelStat?.();
				cancelStat = undefined;
				o.signal?.removeEventListener("abort", onAbort);
				for (const channel of channels.values()) kill(channel);
				channels.clear();
				resolve(ending ?? { kind: "closed", code });
			},
		});
	});
}

/** close codes that mean "don't come back" (`RELAY_CLOSE`) */
export const UPLINK_FINAL_CODES: readonly number[] = Object.values(RELAY_CLOSE);

/** What each final close code tells the person running the uplink, naming the fix. */
export const FINAL_CLOSE_MESSAGES: Record<RelayCloseCode, string> = {
	[RELAY_CLOSE.tokenRefused]:
		"the relay refused this runner's credential: warden host unenroll, then warden host enroll with a new code from the web app",
	[RELAY_CLOSE.tokenRevoked]:
		"this runner's credential was revoked: warden host unenroll, then warden host enroll with a new code from the web app",
	[RELAY_CLOSE.replaced]: "another uplink for this runner took over (is it enrolled on another Mac too?)",
	[RELAY_CLOSE.sessionEnded]: "the hosted session ended",
};

function isFinalCode(code: number): code is RelayCloseCode {
	return UPLINK_FINAL_CODES.includes(code);
}

export type UplinkOutcome =
	| { kind: "final"; code: RelayCloseCode; message: string }
	| { kind: "old-relay"; message: string }
	| { kind: "stopped" };

const FIRST_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;
/** up this long, the next drop starts the backoff over */
const STABLE_MS = 60_000;

/**
 * Redial until aborted, a final close code or a relay too old to talk to. Backoff doubles from 1 s to 30 s, each
 * wait jittered ±25 % (never above 30 s), so runners that dropped together do not redial together.
 */
export async function runUplink(
	o: UplinkOptions & { sleep?: (ms: number) => Promise<void>; now?: () => number }
): Promise<UplinkOutcome> {
	const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
	const random = o.random ?? Math.random;
	const stopped = () => o.signal?.aborted === true;
	const now = o.now ?? Date.now;
	let delay = FIRST_DELAY_MS;
	for (;;) {
		const started = now();
		const end = await serveUplink(o);
		if (end.kind === "old-relay") {
			const message = `the relay speaks protocol ${end.proto}; this warden needs ${RELAY_PROTO} or newer`;
			o.log?.(message);
			return { kind: "old-relay", message };
		}
		if (isFinalCode(end.code)) {
			const message = FINAL_CLOSE_MESSAGES[end.code];
			o.log?.(`uplink closed for good (${end.code}): ${message}`);
			return { kind: "final", code: end.code, message };
		}
		if (stopped()) return { kind: "stopped" };
		if (now() - started > STABLE_MS) delay = FIRST_DELAY_MS;
		const r = Math.min(Math.max(random(), 0), 1);
		const wait = Math.min(MAX_DELAY_MS, Math.round(delay * (0.75 + 0.5 * r)));
		o.log?.(`uplink dropped (${end.code}); again in ${Math.round(wait / 1000)}s`);
		await sleep(wait);
		if (stopped()) return { kind: "stopped" };
		delay = Math.min(delay * 2, MAX_DELAY_MS);
	}
}
