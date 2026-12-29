import { shellQuote } from "@delacour/warden-core/shell-words";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { AuthPin } from "../remote/context";
import { validateRelayUrl } from "./enroll-store";
import { pacer, SEND_MAX_BYTES, type Sleep, sendWhenClear } from "./relay-flow";
import {
	dataFrames,
	decodeControl,
	decodeData,
	type RelayControl,
	type RelayErrorCode,
	STREAM,
} from "./relay-protocol";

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

/**
 * `sameName`: how many of the organization's runners are called `name` now. `under`: the record's own account and
 * organization, when a command here would not use them.
 */
type StaleRecord = { kind: "stale-record"; name: string; sameName: "none" | "one" | "several"; under?: AuthPin };

/** Why a dial did not run its command. Every kind has one fixed line of copy (`relayFailureCopy`). */
export type RelayFailure =
	| { kind: "offline" }
	| { kind: "paused" }
	/** unknown, another org's, revoked and not permitted look the same at the relay, on purpose */
	| { kind: "no-access" }
	/** `no-access`, and the local record `name` points to a runner that is gone (`stale-record.ts`) */
	| StaleRecord
	| { kind: "session" }
	| { kind: "expired" }
	| { kind: "unreachable"; where: string }
	| { kind: "closed"; code: number }
	| { kind: "bad-relay-url"; why: string }
	/** the runner was set to Tailscale only and this dial can no longer be moved there */
	| { kind: "direct-only" }
	/** this computer has no tailnet address */
	| { kind: "tailnet-down" }
	/** the runner has none */
	| { kind: "tailnet-off" }
	| { kind: "tailnet-unreachable"; port: number }
	| { kind: "bad-direct-url" }
	/** warden's API gave no ticket */
	| { kind: "ticket"; why: string }
	/** a Tailscale-only runner's own words */
	| { kind: "runner"; message: string }
	| { kind: "relay"; message: string };

export type RelayFailureKind = RelayFailure["kind"];

const KINDS: readonly RelayFailureKind[] = [
	"offline",
	"paused",
	"no-access",
	"stale-record",
	"session",
	"expired",
	"unreachable",
	"closed",
	"bad-relay-url",
	"direct-only",
	"tailnet-down",
	"tailnet-off",
	"tailnet-unreachable",
	"bad-direct-url",
	"ticket",
	"runner",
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
			return { kind: "direct-only" };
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

const RECORD_GONE = "the runner this host record points to is gone (removed, or you no longer have access)";

/** The environment that makes one command use `pin`. */
function pinEnv(pin: AuthPin): string {
	return [
		...(pin.account !== undefined ? [`WARDEN_ACCOUNT=${shellQuote(pin.account)}`] : []),
		...(pin.organizationId !== undefined ? [`WARDEN_ORG=${shellQuote(pin.organizationId)}`] : []),
	].join(" ");
}

function staleRecordCopy({ name, sameName, under }: StaleRecord): string {
	const word = shellQuote(name);
	const env = under === undefined ? "" : pinEnv(under);
	const again = env === "" ? "" : ` with ${env} set (this record's organization is not the one in use here)`;
	const warden = env === "" ? "warden" : `${env} warden`;
	switch (sameName) {
		case "one":
			return `${RECORD_GONE}, and another runner is now called ${name}: to use that one, run warden host rm ${word}, then try again${again}`;
		case "none":
			return `${RECORD_GONE}: run warden host rm ${word} to forget it, then pick another with warden host ls`;
		case "several":
			return `${RECORD_GONE}, and several runners are now called ${name}: pick one with ${warden} host add ${word} --cloud --host-id <id> (ids: ${warden} host ls --json)`;
	}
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
		case "stale-record":
			return staleRecordCopy(f);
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
		case "direct-only":
			return "the runner now only accepts connections over Tailscale: run the command again";
		case "tailnet-down":
			return "Tailscale is not connected on this computer, and the runner only accepts connections over it: open Tailscale (or run tailscale up), then try again";
		case "tailnet-off":
			return "the runner only accepts connections over Tailscale and has reported no Tailscale address: check that Tailscale is connected on that Mac and that it runs the latest warden (warden host doctor there)";
		case "tailnet-unreachable":
			return `cannot reach the runner over Tailscale: check it is on your tailnet and its access rules allow port ${f.port}`;
		case "bad-direct-url":
			return "the runner's Tailscale address is not usable; nothing was dialled";
		case "ticket":
			return `warden's API gave no ticket for the runner (${f.why}): try again (retryable)`;
		case "runner":
			return `the runner: ${f.message}`;
		case "relay":
			return `the relay: ${f.message}`;
	}
}

/** How each kind's copy starts: the fixed ones in full, the ones that carry a value up to it. */
const COPY_STARTS: ReadonlyArray<[RelayFailureKind, string]> = [
	["offline", relayFailureCopy({ kind: "offline" })],
	["paused", relayFailureCopy({ kind: "paused" })],
	["no-access", relayFailureCopy({ kind: "no-access" })],
	["stale-record", RECORD_GONE],
	["session", relayFailureCopy({ kind: "session" })],
	["expired", relayFailureCopy({ kind: "expired" })],
	["unreachable", "cannot reach the relay ("],
	["closed", "the relay closed the connection before the command ended ("],
	["closed", "the relay is restarting ("],
	["bad-relay-url", "the runner's relay address is not usable ("],
	["direct-only", relayFailureCopy({ kind: "direct-only" })],
	["tailnet-down", relayFailureCopy({ kind: "tailnet-down" })],
	["tailnet-off", relayFailureCopy({ kind: "tailnet-off" })],
	["tailnet-unreachable", "cannot reach the runner over Tailscale: "],
	["bad-direct-url", relayFailureCopy({ kind: "bad-direct-url" })],
	["ticket", "warden's API gave no ticket for the runner ("],
	["runner", "the runner: "],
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

export class StdinFeed {
	sent = false;
	private ended = false;
	private pending: Promise<StdinRead> | undefined;
	private readonly reader: { read: () => Promise<StdinRead> } | undefined;

	constructor(stdin: ReadableStream<Uint8Array> | undefined) {
		this.reader = stdin?.getReader();
		if (this.reader === undefined) this.ended = true;
	}

	/** `put` sends one frame once it may go. A chunk stays pending until its first frame goes, so a retry has it. */
	async pump(ws: WebSocket, put: (frame: Uint8Array) => Promise<boolean>): Promise<void> {
		while (!this.ended && this.reader !== undefined) {
			this.pending ??= this.reader.read();
			const r = await this.pending;
			if (ws.readyState !== WebSocket.OPEN) return;
			if (r.done) this.ended = true;
			else if (!(await this.send(r.value, put))) return;
			this.pending = undefined;
		}
		if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "eof" }));
	}

	private async send(chunk: Uint8Array, put: (frame: Uint8Array) => Promise<boolean>): Promise<boolean> {
		for (const frame of dataFrames(STREAM.stdin, 0, chunk, SEND_MAX_BYTES)) {
			if (!(await put(frame))) return false;
			this.sent = true;
		}
		return true;
	}
}

function onData(o: Pick<SocketDial, "out" | "err">, data: unknown): void {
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

/** One socket that speaks the dial protocol, whoever is at the other end. */
export type SocketDial = Pick<DialOptions, "url" | "cmd" | "out" | "err" | "connect" | "sleep"> & {
	headers: Record<string, string>;
	/**
	 * The other end is the runner itself: stdin waits for its first `flow send: true`, which it sends once the relay
	 * allowed the dial, and a socket that does not open in time is given up (a blocked port drops packets silently).
	 * It is pinged every `pingMs`: a Mac that sleeps or drops off the tailnet sends no close.
	 */
	direct?: { openTimeoutMs: number; pingMs: number };
};

export type Attempt =
	/** `untouched`: nothing the caller or the command can see has happened, so the dial may be made again */
	| { kind: "done"; code: number; failure?: RelayFailure; error?: RelayErrorCode; untouched: boolean }
	| { kind: "restart" }
	| { kind: "unopened"; timedOut: boolean };

/**
 * With `PING_MS`, two minutes: as long as the runner gives a laptop (`direct-server.ts`). A pong waits behind the
 * upload the kernel already took, which on a slow path can be most of that.
 */
const PINGS_UNANSWERED_MAX = 8;

/** Counts pings, not time, so a laptop that slept does not take its own absence for the runner's. */
function watchPeer(ws: WebSocket, everyMs: number, gone: () => void): { heard: () => void; stop: () => void } {
	let unanswered = 0;
	const heard = () => {
		unanswered = 0;
	};
	ws.addEventListener("ping", heard);
	ws.addEventListener("pong", heard);
	const timer = setInterval(() => {
		if (unanswered >= PINGS_UNANSWERED_MAX) return gone();
		unanswered += 1;
		ws.ping();
	}, everyMs);
	return { heard, stop: () => clearInterval(timer) };
}

/**
 * One dial. A 1012 close before any output reached the caller and before any stdin chunk was sent is `restart`: the relay
 * went away (a deploy) before the command did anything this side can see, so the dial may be tried once more. A
 * restarting relay sends a `RELAY` error frame first, as it does for its limits, so that frame is held until the close
 * tells the two apart (or `ERROR_CLOSE_WAIT_MS` passes); every other error frame ends the dial at once.
 */
export function dialOnce(o: SocketDial, stdin: StdinFeed): Promise<Attempt> {
	return new Promise((resolve) => {
		let settled = false;
		let opened = false;
		let touched = false;
		/** a direct dial: the command may have run */
		let started = false;
		let held: { failure: RelayFailure; timer: ReturnType<typeof setTimeout> } | undefined;
		let watch: ReturnType<typeof watchPeer> | undefined;
		const finish = (a: Attempt) => {
			if (settled) return;
			settled = true;
			clearTimeout(held?.timer);
			clearTimeout(openTimer);
			watch?.stop();
			resolve(a);
			try {
				ws.close();
			} catch {
				// already closed
			}
		};
		const failed = (failure: RelayFailure, error?: RelayErrorCode) => {
			const untouched = !touched && !stdin.sent && !started;
			finish({ kind: "done", code: RELAY_FAILED, failure, untouched, ...(error !== undefined ? { error } : {}) });
		};
		// before the socket opened the relay was never reached (retryable); after, it went away mid-command
		const lost = (code: number) => {
			if (!opened) return finish({ kind: "unopened", timedOut: false });
			if (o.direct) {
				// a runner that turns a dial away says so first: a bare close may have cut off its go-ahead, and the command ran
				started = true;
				return failed({ kind: "runner", message: `the connection ended before the command did (${code}): try again` });
			}
			if (code === RELAY_RESTART) {
				if (!touched && !stdin.sent) return finish({ kind: "restart" });
				return failed({ kind: "closed", code });
			}
			return failed(held?.failure ?? { kind: "closed", code });
		};
		const vanished = () => {
			// its go-ahead may be what got lost: the command may have run
			started = true;
			failed({ kind: "runner", message: "it stopped answering before the command ended: try again" });
		};
		const refused = (failure: RelayFailure, error: RelayErrorCode | undefined) => {
			if (failure.kind !== "relay") return failed(failure, error);
			if (o.direct) return failed({ kind: "runner", message: failure.message }, "RELAY");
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
		const ws = (o.connect ?? defaultConnect)(o.url, o.headers);
		const openTimer = o.direct
			? setTimeout(() => finish({ kind: "unopened", timedOut: true }), o.direct.openTimeoutMs)
			: undefined;
		ws.binaryType = "arraybuffer";
		let onHold = o.direct !== undefined;
		const sending = {
			alive: () => !settled && ws.readyState === WebSocket.OPEN,
			held: () => onHold,
			backlog: () => ws.bufferedAmount,
		};
		ws.onopen = () => {
			opened = true;
			clearTimeout(openTimer);
			if (o.direct) watch = watchPeer(ws, o.direct.pingMs, vanished);
			ws.send(JSON.stringify({ t: "open", cmd: o.cmd }));
			const pace = pacer();
			void stdin.pump(ws, async (frame) => {
				await pace(frame.byteLength);
				const sent = await sendWhenClear(sending, frame, (f) => ws.send(f), o.sleep ?? Bun.sleep);
				// the socket drains, so someone is taking the upload
				if (sent) watch?.heard();
				return sent;
			});
		};
		const onControl = (text: string) => {
			const control = decodeControl(text);
			if (control?.t === "exit") return finish({ kind: "done", code: control.code, untouched: false });
			if (control?.t === "flow") {
				onHold = !control.send;
				started ||= control.send && o.direct !== undefined;
				return;
			}
			const failure = relayFailureOfFrame(text);
			if (failure !== undefined) refused(failure, control?.t === "error" ? control.code : undefined);
		};
		ws.onmessage = ({ data }: MessageEvent) => {
			watch?.heard();
			if (typeof data === "string") onControl(data);
			else onData(out, data);
		};
		ws.onerror = () => lost(1006);
		ws.onclose = (event: CloseEvent) => lost(event.code);
	});
}

/** How a dial ended for its caller. */
export type DialEnd = { code: number; failure?: RelayFailure; untouched: boolean };

/** Run `cmd` on the host through the relay, over stdin the caller may hand on to another dial if this one is untouched. */
export async function dialThroughRelay(o: DialOptions, stdin: StdinFeed): Promise<DialEnd> {
	const dial: SocketDial = {
		...o,
		headers: {
			Authorization: `Bearer ${o.token}`,
			"X-Warden-Machine": o.machine,
			...(o.organization !== undefined ? { "X-Warden-Organization": o.organization } : {}),
		},
	};
	let attempt = await dialOnce(dial, stdin);
	if (attempt.kind === "restart") {
		await Bun.sleep(o.restartRetryMs ?? RESTART_RETRY_MS);
		attempt = await dialOnce(dial, stdin);
		// the restart dropped the runner too: offline now most likely means it has not redialled yet, not that it stopped
		if (attempt.kind === "done" && attempt.failure?.kind === "offline") attempt = { kind: "restart" };
	}
	const failed = (failure: RelayFailure): DialEnd => ({ code: RELAY_FAILED, failure, untouched: false });
	if (attempt.kind === "restart") return failed({ kind: "closed", code: RELAY_RESTART });
	if (attempt.kind === "unopened") return failed({ kind: "unreachable", where: hostOf(o.url) });
	return attempt;
}

/** `dialThroughRelay`, its failure (exit 255) printed as one line. */
export async function dialRelay(o: DialOptions): Promise<number> {
	const end = await dialThroughRelay(o, new StdinFeed(o.stdin));
	if (end.failure !== undefined) o.err(new TextEncoder().encode(relayFailureLine(end.failure)));
	return end.code;
}
