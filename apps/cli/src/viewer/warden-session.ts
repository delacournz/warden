/**
 * `warden view`'s live path: the desktop viewer (`kind: "warden"`) answering `warden __device-stream` (run here for a
 * local lease, on the host over ssh for a host lease), NDJSON piped both ways. The publisher's lines go to the viewer's
 * stdin; the viewer's `signal` lines go to the stream's stdin. When no direct path connects this module
 * only reports why; the caller tells the user.
 */
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { parseRelayFailureLine, type RelayFailureKind } from "../hosts/relay-dial";
import {
	type CloseChoice,
	closeChoice,
	type LaunchedViewer,
	type LaunchViewerInput,
	launchViewer,
	type ViewerEvent,
} from "./launch";

/** `__device-stream` as a child process (`Bun.spawn` with piped stdio fits). */
export type StreamProc = {
	writeLine: (line: string) => void;
	closeStdin: () => void;
	/** every stdout line, in order */
	onLine: (listener: (line: string) => void) => void;
	/** the last few stderr lines, one per line, for a failure's reason */
	stderrTail: () => string;
	exited: Promise<number>;
	kill: () => void;
};

export type SpawnStream = (argv: string[], env: Record<string, string | undefined>) => StreamProc;

/** Milliseconds from the start of the view, per phase (undefined = not reached). */
export type Phases = { ready?: number; offer?: number; answer?: number; connected?: number; firstFrame?: number };

export type WardenSessionResult =
	/** the user closed the window; `choice` = the close prompt's answer (absent: a viewer without the prompt) */
	| { kind: "closed"; choice?: CloseChoice; phases: Phases }
	/** another `warden view` of the same device took the window over */
	| { kind: "superseded"; phases: Phases }
	/** the viewer exited without the user closing the window (a crash, an error, a host that went away) */
	| { kind: "viewer_failed"; reason: string; phases: Phases }
	| { kind: "stopped"; phases: Phases }
	| { kind: "lease_gone"; phases: Phases }
	/** the device already has every viewer it takes: say `reason` */
	| { kind: "refused"; reason: string; phases: Phases }
	/**
	 * the stream never connected, or died (`phases.connected` tells which), for
	 * `reason`. `relay` = the relay failure that ended it, which `view-live.ts` may wait out.
	 * `noViewer` = the viewer never opened, so no path was tried.
	 */
	| { kind: "fallback"; reason: string; relay?: RelayFailureKind; noViewer?: true; phases: Phases };

export type WardenSessionInput = {
	/** the viewer executable */
	binary: string;
	/** the viewer's first stdin line (`kind: "warden"`) */
	firstLine: Record<string, unknown>;
	/** the `__device-stream` argv (local, or `ssh … warden __device-stream …`) */
	streamArgv: string[];
	/** added to the stream's env (`WARDEN_VIEW_LEASE` for a local lease) */
	streamEnv?: Record<string, string>;
	/** written to the stream first (`--ice-servers-stdin`), never logged */
	configLine?: string;
	/** where the stream runs, for messages: `this Mac` or the host's name */
	where: string;
	/** no `state: connected` this long after the answer went out → fall back (D3: 5 s) */
	connectTimeoutMs?: number;
	/** no answer this long after start (viewer download done, ssh, helper start) → fall back */
	startTimeoutMs?: number;
	/** false once the lease is gone (checked every `tickMs`; a check may also beat it) */
	leaseAlive: () => boolean;
	tickMs?: number;
	signal?: AbortSignal;
	/** the stream connected (`phases` so far) */
	onConnected?: (phases: Phases) => void;
	spawnStream?: SpawnStream;
};

export const CONNECT_TIMEOUT_MS = 5_000;
/** The connect budget for a viewer's first launch after its download (`view-live.ts`). */
export const FIRST_CONNECT_TIMEOUT_MS = 15_000;
export const START_TIMEOUT_MS = 60_000;
/** A closed stream gets this long to exit before it is killed. */
const STREAM_GRACE_MS = 3_000;
/** An exited stream's output gets this long to be read to the end, in case something else holds the pipe open. */
const DRAIN_MS = 1_000;

/**
 * What the viewer's exit means. Only `closed: window` is the user closing it: exit 0 also covers a view taken over by
 * another one (`superseded`) and a host that died after the window opened (no `closed` at all).
 */
function viewerExit(code: number, events: readonly ViewerEvent[], phases: Phases): WardenSessionResult {
	const error = events.find((e) => e.event === "error");
	if (code !== 0 || error !== undefined) {
		const why = error?.event === "error" && error.message ? `: ${error.message}` : "";
		return { kind: "viewer_failed", reason: `the viewer exited with code ${code}${why}`, phases };
	}
	const closed = events.find((e) => e.event === "closed");
	const reason = closed?.event === "closed" ? closed.reason : undefined;
	if (reason === "window") {
		const choice = closeChoice(events);
		return { kind: "closed", ...(choice ? { choice } : {}), phases };
	}
	if (reason === "superseded") return { kind: "superseded", phases };
	return {
		kind: "viewer_failed",
		reason:
			reason === undefined
				? "the viewer's window went away without being closed"
				: `the viewer ended its session (${reason})`,
		phases,
	};
}

function tagged(line: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(line);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

/** `Bun.spawn` with piped stdio; stderr is kept (its last lines), not shown: the publisher logs unreachable pairs. */
export const bunSpawnStream: SpawnStream = (argv, env) => {
	const proc = Bun.spawn(argv, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	const listeners: Array<(line: string) => void> = [];
	const tail: string[] = [];
	const read = async (stream: ReadableStream<Uint8Array>, each: (line: string) => void) => {
		let rest = "";
		const decoder = new TextDecoder();
		for await (const chunk of stream) {
			const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
			rest = lines.pop() ?? "";
			for (const line of lines) each(line);
		}
		if (rest) each(rest);
	};
	const stdoutRead = read(proc.stdout, (line) => {
		for (const listener of listeners) listener(line);
	}).catch(() => undefined);
	const stderrRead = read(proc.stderr, (line) => {
		tail.push(line);
		if (tail.length > 5) tail.shift();
	}).catch(() => undefined);
	return {
		writeLine: (line) => {
			try {
				proc.stdin.write(`${line}\n`);
				void proc.stdin.flush();
			} catch {
				// the stream already exited
			}
		},
		closeStdin: () => {
			try {
				void proc.stdin.end();
			} catch {
				// already closed
			}
		},
		onLine: (listener) => void listeners.push(listener),
		stderrTail: () => tail.join("\n"),
		// the stream prints why it ends (`LEASE`, a relay failure on stderr) and exits at once: read it before the exit is reported
		exited: proc.exited.then(async (code) => {
			await Promise.race([Promise.all([stdoutRead, stderrRead]), Bun.sleep(DRAIN_MS)]);
			return code;
		}),
		kill: () => proc.kill(),
	};
};

/** `launchViewer`, with a binary that cannot be started (missing, not executable) as an error. */
function tryLaunch(ctx: CommandContext, input: LaunchViewerInput): Result<LaunchedViewer> {
	try {
		return ok(launchViewer(ctx, input));
	} catch (error) {
		return err(error instanceof Error ? error.message : String(error));
	}
}

/** Run one live view until the window closes, Ctrl-C, the lease ends, or the stream never connects. */
export async function runWardenSession(ctx: CommandContext, input: WardenSessionInput): Promise<WardenSessionResult> {
	const started = performance.now();
	const phases: Phases = {};
	const mark = (phase: keyof Phases) => {
		phases[phase] ??= Math.round(performance.now() - started);
	};
	const stream = (input.spawnStream ?? bunSpawnStream)(input.streamArgv, { ...ctx.env, ...input.streamEnv });
	if (input.configLine !== undefined) stream.writeLine(input.configLine);

	let settle: (result: WardenSessionResult) => void = () => undefined;
	const done = new Promise<WardenSessionResult>((resolve) => {
		settle = resolve;
	});
	let connected = false;
	let connectTimer: ReturnType<typeof setTimeout> | undefined;
	const fallback = (reason: string) => {
		if (!connected) settle({ kind: "fallback", reason, phases });
	};
	const startTimer = setTimeout(
		() =>
			fallback(`the stream on ${input.where} did not start in ${(input.startTimeoutMs ?? START_TIMEOUT_MS) / 1000} s`),
		input.startTimeoutMs ?? START_TIMEOUT_MS
	);

	const noViewer = (why: string): WardenSessionResult => ({
		kind: "fallback",
		reason: `the viewer could not open: ${why}`,
		noViewer: true,
		phases,
	});
	const closeViewer = new AbortController();
	const launched = tryLaunch(ctx, {
		binary: input.binary,
		firstLine: JSON.stringify(input.firstLine),
		detach: false,
		signal: closeViewer.signal,
		onEvent: (event) => {
			if (event.event === "ready") mark("ready");
			if (event.event === "streaming") mark("firstFrame");
		},
		onSignal: (data) => {
			if (data.t === "answer" && phases.answer === undefined) {
				mark("answer");
				clearTimeout(startTimer);
				const ms = input.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
				connectTimer = setTimeout(() => fallback(`no direct path to ${input.where} in ${ms / 1000} s`), ms);
			}
			stream.writeLine(JSON.stringify(data));
		},
	});
	if (!launched.success) {
		clearTimeout(startTimer);
		stream.kill();
		return noViewer(launched.error);
	}
	const viewer = launched.data;
	if (viewer.detached) throw new Error("a warden session is never detached");

	const errorOf = (message: Record<string, unknown>) =>
		typeof message.message === "string" ? message.message : "the stream failed";
	stream.onLine((line) => {
		const message = tagged(line);
		if (message === undefined) return;
		if (message.t === "offer") mark("offer");
		if (message.t === "error" && message.code === "VIEWERS") {
			settle({ kind: "refused", reason: errorOf(message), phases });
		}
		if (message.t === "error" && message.code === "LEASE" && connected) settle({ kind: "lease_gone", phases });
		if (message.t === "error" && !connected) fallback(errorOf(message));
		if (message.t === "state" && message.state === "connected" && !connected) {
			connected = true;
			mark("connected");
			clearTimeout(connectTimer);
			clearTimeout(startTimer);
			input.onConnected?.({ ...phases });
		}
		if (viewer.isOpen()) viewer.writeLine(line);
	});
	const poll = setInterval(() => {
		if (!input.leaseAlive()) settle({ kind: "lease_gone", phases });
	}, input.tickMs ?? 250);

	void viewer.exited.then((code) => {
		const error = viewer.events.find((e) => e.event === "error");
		if (error?.event === "error" && !connected) settle(noViewer(error.message));
		settle(viewerExit(code, viewer.events, phases));
	});
	// Whatever ends first wins: a window close or Ctrl-C settles before the stream we then close exits.
	void stream.exited.then((code) => {
		// another viewer released the device: the stream dies with it, and a page would have nothing to show
		if (connected && !input.leaseAlive()) return settle({ kind: "lease_gone", phases });
		const stderr = stream.stderrTail();
		const why = stderr.replaceAll("\n", " | ");
		const relay = parseRelayFailureLine(stderr)?.kind;
		const when = connected ? "ended" : "ended before it connected";
		settle({
			kind: "fallback",
			reason: `the stream on ${input.where} ${when} (exit ${code}${why ? `: ${why}` : ""})`,
			...(relay !== undefined ? { relay } : {}),
			phases,
		});
	});
	if (input.signal?.aborted) settle({ kind: "stopped", phases });
	input.signal?.addEventListener("abort", () => settle({ kind: "stopped", phases }), { once: true });

	const result = await done;
	clearTimeout(startTimer);
	clearTimeout(connectTimer);
	clearInterval(poll);
	stream.writeLine('{"t":"close"}');
	stream.closeStdin();
	closeViewer.abort();
	const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
	const gone = await Promise.race([stream.exited.then(() => true), sleep(STREAM_GRACE_MS).then(() => false)]);
	if (!gone) stream.kill();
	if (viewer.isOpen()) await Promise.race([viewer.exited, sleep(STREAM_GRACE_MS)]);
	return result;
}
