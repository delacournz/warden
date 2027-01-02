/**
 * Starting the desktop viewer (`apps/desktop`) and speaking its stdio contract, whatever the session: the caller
 * builds the first stdin line, this module spawns the process, writes it and reads the events back.
 */
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";

/** How long a closed viewer gets to exit on its own before it is killed. */
export const CLOSE_GRACE_MS = 5_000;
/** How long an exited viewer's stdout gets to be read to the end before its exit is reported anyway. */
const STDOUT_DRAIN_MS = 1_000;

export type ViewerEvent =
	| { event: "ready" }
	| { event: "streaming" }
	| { event: "error"; message: string }
	/** the user closed the window from its prompt: `release` = Shut down (stop the device, end the lease) */
	| { event: "close"; release: boolean }
	/**
	 * why the window's session ended, just before exit 0: `window` = the user closed it, `superseded` = another view of
	 * the same device took the window, `eof` = we closed stdin. A viewer whose host died prints none.
	 */
	| { event: "closed"; reason: string };

/** The viewer process as `launchViewer` drives it. Injected (`ctx.spawn`) so tests never start a window. */
export type ViewerProc = {
	pid: number;
	/** one JSON line to the viewer's stdin */
	writeLine: (line: string) => void;
	/** EOF on stdin: an attached viewer exits on it */
	closeStdin: () => void;
	/** every line the viewer prints on stdout */
	onLine: (listener: (line: string) => void) => void;
	/** resolves with the exit code */
	exited: Promise<number>;
	kill: () => void;
	/** stop tracking the process so this one can exit and leave it running */
	release: () => void;
};

export type SpawnViewer = (
	cmd: string[],
	env: Record<string, string | undefined>,
	opts: { detached: boolean }
) => ViewerProc;

/** `Bun.spawn` with piped stdin; stdout is read only for an attached viewer (a detached one outlives the pipe). */
export const bunSpawnViewer: SpawnViewer = (cmd, env, { detached }) => {
	const proc = Bun.spawn(cmd, { env, stdin: "pipe", stdout: detached ? "ignore" : "pipe", stderr: "ignore" });
	const listeners: Array<(line: string) => void> = [];
	const stdout = proc.stdout;
	let drained: Promise<void> = Promise.resolve();
	if (!detached && stdout instanceof ReadableStream) {
		drained = (async () => {
			let rest = "";
			const decoder = new TextDecoder();
			for await (const chunk of stdout) {
				const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
				rest = lines.pop() ?? "";
				for (const line of lines) for (const listener of listeners) listener(line);
			}
			if (rest !== "") for (const listener of listeners) listener(rest);
		})().catch(() => undefined);
	}
	// The viewer prints its last line (`closed`) and exits at once: report the exit only once stdout has been read to
	// the end, or the line can arrive after the caller has looked. Capped, in case something else holds the pipe open.
	const exited = proc.exited.then(async (code) => {
		await Promise.race([drained, Bun.sleep(STDOUT_DRAIN_MS)]);
		return code;
	});
	return {
		pid: proc.pid,
		writeLine: (line) => {
			proc.stdin.write(`${line}\n`);
			void proc.stdin.flush();
		},
		closeStdin: () => void proc.stdin.end(),
		onLine: (listener) => void listeners.push(listener),
		exited,
		kill: () => proc.kill(),
		release: () => proc.unref(),
	};
};

/** A `{"event":"signal","data":{…}}` line's data (a `warden` session's line for its publisher), else undefined. */
export function parseViewerSignal(line: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(line);
		if (typeof parsed !== "object" || parsed === null || Reflect.get(parsed, "event") !== "signal") return undefined;
		const data: unknown = Reflect.get(parsed, "data");
		return typeof data === "object" && data !== null && !Array.isArray(data)
			? (data as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

/** One stdout line as a contract event; `undefined` for anything else. */
export function parseViewerEvent(line: string): ViewerEvent | undefined {
	try {
		const data: unknown = JSON.parse(line);
		if (typeof data !== "object" || data === null || !("event" in data)) return undefined;
		if (data.event === "ready" || data.event === "streaming") return { event: data.event };
		if (data.event === "error") return { event: "error", message: "message" in data ? String(data.message) : "" };
		if (data.event === "close") return { event: "close", release: "release" in data && data.release === true };
		if (data.event === "closed") return { event: "closed", reason: "reason" in data ? String(data.reason) : "" };
	} catch {
		// not a protocol line
	}
	return undefined;
}

/** The close prompt's answer: `shutdown` = stop the device and end the lease, `keep` = leave both. */
export type CloseChoice = "shutdown" | "keep";

/** What the user answered when closing the window; undefined when it closed without the prompt. */
export function closeChoice(events: readonly ViewerEvent[]): CloseChoice | undefined {
	const close = events.find((e) => e.event === "close");
	if (close?.event !== "close") return undefined;
	return close.release ? "shutdown" : "keep";
}

export type LaunchViewerInput = {
	/** the viewer executable, from `locateViewer` / `fetchViewer` */
	binary: string;
	/** the session's first stdin line (the viewer's process contract), written as given */
	firstLine: string;
	/** write the line and walk away: stdin is closed and the process released, so it outlives this one */
	detach: boolean;
	/** aborts to close the viewer (Ctrl+C): stdin is closed, then the process is killed after `CLOSE_GRACE_MS` */
	signal?: AbortSignal;
	/** the viewer's environment; unset = `ctx.env` */
	env?: Record<string, string | undefined>;
	/** each `signal` line's data (a `warden` session), in order; never kept in `events` */
	onSignal?: (data: Record<string, unknown>) => void;
	/** each contract event as it arrives (also kept in `events`) */
	onEvent?: (event: ViewerEvent) => void;
};

export type LaunchedViewer =
	| { detached: true; pid: number; events: ViewerEvent[] }
	| {
			detached: false;
			pid: number;
			/** every event printed so far (filled in as they arrive) */
			events: ViewerEvent[];
			/** resolves with the exit code */
			exited: Promise<number>;
			isOpen: () => boolean;
			/** a later stdin line, e.g. a session refresh */
			writeLine: (line: string) => void;
	  };

/**
 * Spawn the viewer (`ctx.spawn`, else `Bun.spawn`) and hand it its session's first line. A binary that cannot be
 * started (missing, not executable) is an error.
 */
export function launchViewer(ctx: CommandContext, input: LaunchViewerInput): Result<LaunchedViewer> {
	try {
		return ok(startViewer(ctx, input));
	} catch (error) {
		return err(`the viewer could not open: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function startViewer(ctx: CommandContext, input: LaunchViewerInput): LaunchedViewer {
	const spawn = ctx.spawn ?? bunSpawnViewer;
	const proc = spawn([input.binary], input.env ?? ctx.env, { detached: input.detach });
	const events: ViewerEvent[] = [];
	proc.onLine((line) => {
		const event = parseViewerEvent(line);
		if (event) {
			events.push(event);
			input.onEvent?.(event);
		}
		const data = input.onSignal ? parseViewerSignal(line) : undefined;
		if (data) input.onSignal?.(data);
	});
	proc.writeLine(input.firstLine);

	if (input.detach) {
		proc.closeStdin();
		proc.release();
		return { detached: true, pid: proc.pid, events };
	}

	const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
	let open = true;
	const exited = proc.exited.then((code) => {
		open = false;
		return code;
	});
	const close = async () => {
		proc.closeStdin();
		await Promise.race([exited, sleep(CLOSE_GRACE_MS)]);
		if (open) proc.kill();
	};
	if (input.signal?.aborted) void close();
	else input.signal?.addEventListener("abort", () => void close(), { once: true });

	return { detached: false, pid: proc.pid, events, exited, isOpen: () => open, writeLine: proc.writeLine };
}
