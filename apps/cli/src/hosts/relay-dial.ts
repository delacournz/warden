import { err, ok, type Result } from "@delacour/warden-types/result";
import { validateRelayUrl } from "./enroll-store";
import { clearToSend, pacer, type Sleep } from "./relay-flow";
import { dataFrames, decodeControl, decodeData, type RelayControl, STREAM } from "./relay-protocol";

/**
 * Laptop side of a relayed runner: one command over one WebSocket to the relay service (its own address, the
 * runner's `relayUrl` from `GET /v1/hosts`, never derived from the API URL), which hands it to the runner's uplink.
 * Behaves like `ssh host -- <cmd>` to its caller: stdio is the command's, the exit code is the command's, and the
 * relay's own failure is exit 255 with one `relay[<kind>]: <copy>` line on stderr (`parseRelayFailureLine`).
 */

/** ssh's exit code for its own failure */
export const RELAY_FAILED = 255;

/** The close code of a relay that is restarting (a deploy): the dial is tried once more after `RESTART_RETRY_MS`. */
export const RELAY_RESTART = 1012;
/** Longer than a dropped runner's first redial (`runUplink`: up to 1.25 s), so the retry seldom finds it offline. */
const RESTART_RETRY_MS = 3000;
/** How long a `RELAY` error frame waits for the close behind it, whose code says whether the relay is restarting. */
const ERROR_CLOSE_WAIT_MS = 1000;

export type DialOptions = {
	/** `<relayUrl>/v1/hosts/<id>/dial` (`dialUrl`) */
	url: string;
	token: string;
	organization?: string;
	/** this laptop's machine id (`X-Warden-Machine`); the relay derives the host owner from it and the session */
	machine: string;
	cmd: readonly string[];
	stdin?: ReadableStream<Uint8Array>;
	out: (chunk: Uint8Array) => void;
	err: (chunk: Uint8Array) => void;
	/** test seam */
	connect?: (url: string, headers: Record<string, string>) => WebSocket;
	/** test seam: the poll while an upload waits (default `Bun.sleep`) */
	sleep?: Sleep;
	/** test seam: the wait before the one retry after a relay restart (default `RESTART_RETRY_MS`) */
	restartRetryMs?: number;
};

/**
 * `<relayUrl>/v1/hosts/<id>/dial`, with `relayUrl` held to the rule the runner's own uplink uses (`wss://`, or `ws://`
 * to localhost only; no path, query or credentials). Anything else is refused and nothing is dialled; the error never
 * repeats the raw address (it may carry credentials).
 */
export function dialUrl(relayUrl: string, hostId: string): Result<string> {
	const base = validateRelayUrl(relayUrl);
	if (!base.success) return err(`the runner's relay address is not usable (${base.error}); nothing was dialled`);
	return ok(`${base.data}/v1/hosts/${encodeURIComponent(hostId)}/dial`);
}

/** Why a dial did not run its command. Every kind has one fixed line of copy (`relayFailureCopy`). */
export type RelayFailure =
	| { kind: "offline" }
	| { kind: "paused" }
	/** unknown, another org's, revoked and not permitted look the same at the relay, on purpose */
	| { kind: "no-access" }
	| { kind: "session" }
	| { kind: "expired" }
	| { kind: "unreachable"; where: string }
	| { kind: "closed"; code: number }
	| { kind: "bad-relay-url"; why: string }
	| { kind: "relay"; message: string };

export type RelayFailureKind = RelayFailure["kind"];

const KINDS: readonly RelayFailureKind[] = [
	"offline",
	"paused",
	"no-access",
	"session",
	"expired",
	"unreachable",
	"closed",
	"bad-relay-url",
	"relay",
];

/** The relay's `error` frame as a failure. `RELAY` (a full channel table, a slow transfer, a restart) keeps its text. */
export function relayFailureFromError(control: Extract<RelayControl, { t: "error" }>): RelayFailure {
	switch (control.code) {
		case "HOST_AUTH":
			return { kind: "session" };
		case "HOST_ACCESS_REMOVED":
		case "HOST_UNKNOWN":
			return { kind: "no-access" };
		case "HOST_EXPIRED":
			return { kind: "expired" };
		case "HOST_OFFLINE":
			return { kind: "offline" };
		case "HOST_PAUSED":
			return { kind: "paused" };
		case "HOST_DIRECT_ONLY":
		case "RELAY":
			return { kind: "relay", message: control.message };
	}
}

const UNDESCRIBED = "an error the relay did not describe";

/**
 * A text frame from the relay as a failure: a known `error` frame by its code, and an `error` frame whose code this
 * build does not know (a newer relay) as a generic relay failure carrying the relay's message, never a silent close.
 * Anything that is not an `error` frame is undefined.
 */
export function relayFailureOfFrame(text: string): RelayFailure | undefined {
	const control = decodeControl(text);
	if (control !== undefined) return control.t === "error" ? relayFailureFromError(control) : undefined;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null || Reflect.get(raw, "t") !== "error") return undefined;
	const message = Reflect.get(raw, "message");
	return { kind: "relay", message: typeof message === "string" && message !== "" ? message : UNDESCRIBED };
}

/** The one line a member reads for each failure. */
export function relayFailureCopy(f: RelayFailure): string {
	switch (f.kind) {
		case "offline":
			return "the runner is offline: start it again on that Mac (warden host service start), or pick another with warden host ls";
		case "paused":
			return "the runner is paused by an organization admin: ask them to resume it, or pick another with warden host ls";
		case "no-access":
			return "no such runner, or you do not have access";
		case "session":
			return "your session has expired: run warden login";
		case "expired":
			return "the hosted Mac's session ended: renew it or pick another runner";
		case "unreachable":
			return `cannot reach the relay (${f.where}): check the network and try again (retryable)`;
		case "closed":
			return f.code === RELAY_RESTART
				? `the relay is restarting (${f.code}): try again in a moment (retryable)`
				: `the relay closed the connection before the command ended (${f.code}): try again`;
		case "bad-relay-url":
			return f.why;
		case "relay":
			return `the relay: ${f.message}`;
	}
}

/** How each kind's copy starts: the fixed ones in full, the ones that carry a value up to it. */
const COPY_STARTS: ReadonlyArray<[RelayFailureKind, string]> = [
	["offline", relayFailureCopy({ kind: "offline" })],
	["paused", relayFailureCopy({ kind: "paused" })],
	["no-access", relayFailureCopy({ kind: "no-access" })],
	["session", relayFailureCopy({ kind: "session" })],
	["expired", relayFailureCopy({ kind: "expired" })],
	["unreachable", "cannot reach the relay ("],
	["closed", "the relay closed the connection before the command ended ("],
	["closed", "the relay is restarting ("],
	["bad-relay-url", "the runner's relay address is not usable ("],
	["relay", "the relay: "],
];

/** The failure kind a line of relay copy (`relayFailureCopy`) says, if it is one. */
export function relayKindOfCopy(text: string): RelayFailureKind | undefined {
	return COPY_STARTS.find(([, start]) => text.startsWith(start))?.[0];
}

/** The stderr line `__relay-dial` prints for a failure: `relay[<kind>]: <copy>`. */
export function relayFailureLine(f: RelayFailure): string {
	return `relay[${f.kind}]: ${relayFailureCopy(f)}\n`;
}

const LINE = /^relay\[([a-z-]+)\]: (.*)$/m;

/** The failure line in a dial's stderr, if there is one. */
export function parseRelayFailureLine(stderr: string): { kind: RelayFailureKind; message: string } | undefined {
	const m = LINE.exec(stderr);
	const kind = KINDS.find((k) => k === m?.[1]);
	return kind !== undefined && m?.[2] !== undefined ? { kind, message: m[2] } : undefined;
}

const defaultConnect = (url: string, headers: Record<string, string>): WebSocket =>
	// Bun's WebSocket takes request headers (the bearer token never rides the URL)
	new WebSocket(url, { headers });

/**
 * The caller's stdin, read once across dial attempts: a read that resolves after its socket closed is kept for the
 * next attempt, so nothing is lost or sent twice. `sent` = a chunk reached a relay (the dial may not be repeated).
 */
type StdinRead = { done: true; value?: Uint8Array } | { done: false; value: Uint8Array };

class StdinFeed {
	sent = false;
	private ended = false;
	private pending: Promise<StdinRead> | undefined;
	private readonly reader: { read: () => Promise<StdinRead> } | undefined;

	constructor(stdin: ReadableStream<Uint8Array> | undefined) {
		this.reader = stdin?.getReader();
		if (this.reader === undefined) this.ended = true;
	}

	/** `clear` waits for leave to send one frame. A chunk stays pending until its first frame goes, so a retry has it. */
	async pump(ws: WebSocket, clear: (bytes: number) => Promise<boolean>): Promise<void> {
		while (!this.ended && this.reader !== undefined) {
			this.pending ??= this.reader.read();
			const r = await this.pending;
			if (ws.readyState !== WebSocket.OPEN) return;
			if (r.done) this.ended = true;
			else if (!(await this.send(ws, r.value, clear))) return;
			this.pending = undefined;
		}
		if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "eof" }));
	}

	private async send(ws: WebSocket, chunk: Uint8Array, clear: (bytes: number) => Promise<boolean>): Promise<boolean> {
		for (const frame of dataFrames(STREAM.stdin, 0, chunk)) {
			if (!(await clear(frame.byteLength))) return false;
			ws.send(frame);
			this.sent = true;
		}
		return true;
	}
}

function onData(o: DialOptions, data: unknown): void {
	const frame = data instanceof ArrayBuffer ? decodeData(new Uint8Array(data)) : undefined;
	if (frame?.stream === STREAM.stdout) o.out(frame.payload);
	else if (frame?.stream === STREAM.stderr) o.err(frame.payload);
}

function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return "relay";
	}
}

type Attempt = { kind: "done"; code: number; failure?: RelayFailure } | { kind: "restart" };

/**
 * One dial. A 1012 close before any output reached the caller and before any stdin chunk was sent is `restart`: the relay
 * went away (a deploy) before the command did anything this side can see, so the dial may be tried once more. A
 * restarting relay sends a `RELAY` error frame first, as it does for its limits, so that frame is held until the close
 * tells the two apart (or `ERROR_CLOSE_WAIT_MS` passes); every other error frame ends the dial at once.
 */
function dialOnce(o: DialOptions, headers: Record<string, string>, stdin: StdinFeed): Promise<Attempt> {
	return new Promise((resolve) => {
		let settled = false;
		let opened = false;
		let touched = false;
		let held: { failure: RelayFailure; timer: ReturnType<typeof setTimeout> } | undefined;
		const finish = (a: Attempt) => {
			if (settled) return;
			settled = true;
			clearTimeout(held?.timer);
			resolve(a);
			try {
				ws.close();
			} catch {
				// already closed
			}
		};
		const failed = (failure: RelayFailure) => finish({ kind: "done", code: RELAY_FAILED, failure });
		// before the socket opened the relay was never reached (retryable); after, it went away mid-command
		const lost = (code: number) => {
			if (!opened) return failed({ kind: "unreachable", where: hostOf(o.url) });
			if (code === RELAY_RESTART) {
				if (!touched && !stdin.sent) return finish({ kind: "restart" });
				return failed({ kind: "closed", code });
			}
			return failed(held?.failure ?? { kind: "closed", code });
		};
		const refused = (failure: RelayFailure) => {
			if (failure.kind !== "relay") return failed(failure);
			held ??= { failure, timer: setTimeout(() => failed(failure), ERROR_CLOSE_WAIT_MS) };
		};
		const out = {
			...o,
			out: (c: Uint8Array) => {
				touched = true;
				o.out(c);
			},
			err: (c: Uint8Array) => {
				touched = true;
				o.err(c);
			},
		};
		const ws = (o.connect ?? defaultConnect)(o.url, headers);
		ws.binaryType = "arraybuffer";
		let onHold = false;
		const sending = {
			alive: () => !settled && ws.readyState === WebSocket.OPEN,
			held: () => onHold,
			backlog: () => ws.bufferedAmount,
		};
		ws.onopen = () => {
			opened = true;
			ws.send(JSON.stringify({ t: "open", cmd: o.cmd }));
			const pace = pacer();
			void stdin.pump(ws, async (bytes) => {
				await pace(bytes);
				return clearToSend(sending, o.sleep ?? Bun.sleep);
			});
		};
		ws.onmessage = (event: MessageEvent) => {
			if (typeof event.data !== "string") return onData(out, event.data);
			const control = decodeControl(event.data);
			if (control?.t === "exit") return finish({ kind: "done", code: control.code });
			if (control?.t === "flow") {
				onHold = !control.send;
				return;
			}
			const failure = relayFailureOfFrame(event.data);
			if (failure !== undefined) refused(failure);
		};
		ws.onerror = () => lost(1006);
		ws.onclose = (event: CloseEvent) => lost(event.code);
	});
}

/** Run `cmd` on the host through the relay; resolves its exit code (255 = the relay failed, with one failure line). */
export async function dialRelay(o: DialOptions): Promise<number> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${o.token}`,
		"X-Warden-Machine": o.machine,
		...(o.organization !== undefined ? { "X-Warden-Organization": o.organization } : {}),
	};
	const stdin = new StdinFeed(o.stdin);
	let attempt = await dialOnce(o, headers, stdin);
	if (attempt.kind === "restart") {
		await Bun.sleep(o.restartRetryMs ?? RESTART_RETRY_MS);
		attempt = await dialOnce(o, headers, stdin);
		// the restart dropped the runner too: offline now most likely means it has not redialled yet, not that it stopped
		if (attempt.kind === "done" && attempt.failure?.kind === "offline") attempt = { kind: "restart" };
	}
	const done: Attempt & { kind: "done" } =
		attempt.kind === "restart"
			? { kind: "done", code: RELAY_FAILED, failure: { kind: "closed", code: RELAY_RESTART } }
			: attempt;
	if (done.failure !== undefined) o.err(new TextEncoder().encode(relayFailureLine(done.failure)));
	return done.code;
}
