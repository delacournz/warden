import { hostOwnerEnv } from "@delacour/warden-core/hosts/registry";
import { hostOwnerFromRelay, sameRelayOwner } from "@delacour/warden-core/types";
import { relayChannelEnv } from "../commands/host-serve";
import { isBlocked, type Pace, SEND_MAX_BYTES, type SendState, type Sleep, sendWhenClear } from "./relay-flow";
import { dataFrames, RELAY_LIMITS, type RelayOwner, STREAM, type Stream } from "./relay-protocol";
import { commandWord } from "./relay-word";
import { shellQuote } from "./ssh";

/**
 * The commands a runner is running for laptops, however each one arrived: through the relay (`uplink.ts`) or straight
 * over the tailnet (`direct-listen.ts`). One table per uplink connection, so both count against the same limits. Each
 * channel is `__host-serve --relay-owner <owner>` in its own process group.
 */

export type ChannelProc = {
	/**
	 * stdin bytes; dropped (never thrown) once stdin is closed or the process is gone. A promise settles once the
	 * process has read them: until then they are held in memory here.
	 */
	write: (chunk: Uint8Array) => unknown;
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
			if (!stdinOpen) return undefined;
			try {
				return Promise.resolve(proc.stdin.write(chunk)).catch(() => undefined);
			} catch {
				stdinOpen = false;
				return undefined;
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

/**
 * The channel's argv and env: the relay's owner as a flag (`hostOwnerEnv`, org kept), its command line where sshd
 * would put it, and the relay channel env ({@link relayChannelEnv}: the capacity setting) laid over last so nothing in
 * the uplink's own env can change it.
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

/** Where one channel's frames go. */
export type ChannelLink = {
	/** the channel number its data frames carry (0 on a direct dial, which has a socket of its own) */
	ch: number;
	send: (frame: Uint8Array) => void;
	/** false once the socket is gone */
	open: () => boolean;
	/** bytes the socket has taken that are not on the wire yet */
	backlog: () => number;
	/** one per socket, shared by every channel on it */
	pace: Pace;
};

export type Channel = {
	readonly user: string;
	/** stdin bytes; dropped once stdin is closed. As {@link ChannelProc.write} */
	write: (chunk: Uint8Array) => unknown;
	/** close stdin */
	eof: () => void;
	/** `true`: its output waits (the other end said `flow send: false`) */
	hold: (held: boolean) => void;
	/** end it: nothing more is sent, and its whole process group is killed */
	end: () => void;
};

export type ChannelStart = {
	owner: RelayOwner;
	cmd: readonly string[];
	link: ChannelLink;
	/** laid over the channel's env last */
	env?: Record<string, string | undefined>;
	/** its output is all sent and its process gone; also called for a channel that was ended */
	onExit: (code: number) => void;
};

export type ChannelTableOptions = {
	/** the warden argv each channel runs */
	self: readonly string[];
	env: Record<string, string | undefined>;
	/** every owner must carry exactly this org */
	organizationId: string;
	spawn?: ChannelSpawn;
	/** after a channel's leader exits, how long its output may drain (default {@link DRAIN_GRACE_MS}) */
	drainGraceMs?: number;
	/** the poll while a channel's output waits for leave to be sent (default `Bun.sleep`) */
	poll?: Sleep;
	/** why nothing may start now, whoever asks (this warden is being replaced); undefined = go ahead */
	closed?: () => string | undefined;
	/** a command was refused here, before any `__host-serve` ran: who asked (as the relay said) and why */
	onRefused?: (owner: RelayOwner | undefined, cmd: readonly string[], reason: string) => void;
	/** a command started; `word` as {@link commandWord} */
	onStart?: (word: string) => void;
};

export type ChannelTable = {
	/** why this command may not start now, in words about the caller's own request only; undefined = it may */
	refusal: (owner: RelayOwner | undefined, cmd: readonly string[]) => string | undefined;
	/** start it; throws what the spawn throws */
	start: (o: ChannelStart) => Channel;
	/** what runs now: `claim`s, which may only be waiting for a device, and everything else */
	commands: () => { claims: number; others: number };
	/** end every channel */
	endAll: () => void;
};

export function createChannelTable(o: ChannelTableOptions): ChannelTable {
	const live = new Set<Channel>();
	const claims = new Set<Channel>();
	const sleep = o.poll ?? Bun.sleep;

	const start = ({ owner, cmd, link, env, onExit }: ChannelStart): Channel => {
		const run = channelCommand(o.self, o.env, owner, cmd);
		const proc = (o.spawn ?? bunChannel)(run.argv, { ...run.env, ...env });
		let stdinOpen = true;
		let held = false;
		let ended = false;
		const channel: Channel = {
			user: owner.user,
			write: (chunk) => {
				if (!stdinOpen) return undefined;
				try {
					return proc.write(chunk);
				} catch {
					stdinOpen = false;
					return undefined;
				}
			},
			eof: () => {
				if (!stdinOpen) return;
				stdinOpen = false;
				try {
					proc.end();
				} catch {
					// stdin already gone
				}
			},
			hold: (value) => {
				held = value;
			},
			end: () => {
				ended = true;
				try {
					proc.kill();
				} catch {
					// gone already
				}
			},
		};
		live.add(channel);
		const word = commandWord(cmd);
		if (word === "claim") claims.add(channel);
		o.onStart?.(word);
		const exited = proc.exited.then((code) => {
			// a process the command left behind (a served driver) must not hold the channel open
			proc.kill();
			return code;
		});
		const sending: SendState = { alive: () => link.open() && !ended, held: () => held, backlog: link.backlog };
		const grace = drainGrace(exited, o.drainGraceMs ?? DRAIN_GRACE_MS, () => isBlocked(sending), sleep);
		const forward = (stream: Stream) => async (chunk: Uint8Array) => {
			for (const frame of dataFrames(stream, link.ch, chunk, SEND_MAX_BYTES)) {
				await link.pace(frame.byteLength);
				if (!(await sendWhenClear(sending, frame, link.send, sleep))) return false;
			}
			return true;
		};
		const out = pump(proc.stdout, forward(STREAM.stdout), grace);
		const err = pump(proc.stderr, forward(STREAM.stderr), grace);
		void Promise.all([exited, out, err]).then(([code]) => {
			// nothing is left to send: a channel told to wait after its last frame would never hear `send: true`
			ended = true;
			live.delete(channel);
			claims.delete(channel);
			onExit(code);
		});
		return channel;
	};

	const refusal: ChannelTable["refusal"] = (owner, cmd) => {
		const problem = openProblem(cmd, owner, o.organizationId);
		if (problem !== undefined) return problem;
		const closed = o.closed?.();
		if (closed !== undefined) return closed;
		if (live.size >= RELAY_LIMITS.maxChannelsPerHost) {
			return "refused: this runner has no free channel now, try again shortly";
		}
		const mine = [...live].filter((c) => c.user === owner?.user).length;
		if (mine < RELAY_LIMITS.maxChannelsPerUser) return undefined;
		return `refused: you have ${RELAY_LIMITS.maxChannelsPerUser} channels open on this runner already`;
	};

	return {
		refusal: (owner, cmd) => {
			const reason = refusal(owner, cmd);
			if (reason !== undefined) o.onRefused?.(owner, cmd, reason);
			return reason;
		},
		start,
		commands: () => ({ claims: claims.size, others: live.size - claims.size }),
		endAll: () => {
			for (const channel of live) channel.end();
			live.clear();
			claims.clear();
		},
	};
}
