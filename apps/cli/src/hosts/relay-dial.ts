import { err, ok, type Result } from "@delacour/warden-types/result";
import { validateRelayUrl } from "./enroll-store";
import { decodeControl, decodeData, encodeData, type RelayControl, STREAM } from "./relay-protocol";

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
const RESTART_RETRY_MS = 1000;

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
	/** test seam: the wait before the one retry after a relay restart (default 1 s) */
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

/**
 * The relay's `HOST_OFFLINE` message for a paused runner. The frozen codec has no paused code, so this text is the
 * only way to tell pause from offline; any other `HOST_OFFLINE` text reads as offline.
 */
export const RELAY_PAUSED_MESSAGE = "the host is paused by an organization admin";

/** The relay's `error` frame as a failure. `RELAY` (a full channel table, a slow transfer, a restart) keeps its text. */
export function relayFailureFromError(control: Extract<RelayControl, { t: "error" }>): RelayFailure {
	switch (control.code) {
		case "HOST_AUTH":
			return { kind: "session" };
		case "HOST_UNKNOWN":
			return { kind: "no-access" };
		case "HOST_EXPIRED":
			return { kind: "expired" };
		case "HOST_OFFLINE":
			return control.message === RELAY_PAUSED_MESSAGE ? { kind: "paused" } : { kind: "offline" };
		case "RELAY":
			return { kind: "relay", message: control.message };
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

async function pumpStdin(ws: WebSocket, stdin: ReadableStream<Uint8Array> | undefined): Promise<void> {
	if (stdin !== undefined) {
		for await (const chunk of stdin) {
			if (ws.readyState !== WebSocket.OPEN) return;
			ws.send(encodeData(STREAM.stdin, 0, chunk));
		}
	}
	if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "eof" }));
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
 * One dial. A 1012 close before any output reached the caller and before any stdin was sent is `restart`: the relay
 * went away (a deploy) before the command did anything this side can see, so the dial may be tried once more.
 */
function dialOnce(o: DialOptions, headers: Record<string, string>): Promise<Attempt> {
	return new Promise((resolve) => {
		let settled = false;
		let opened = false;
		let touched = false;
		const finish = (a: Attempt) => {
			if (settled) return;
			settled = true;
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
			if (code === RELAY_RESTART && !touched) return finish({ kind: "restart" });
			return failed({ kind: "closed", code });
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
		ws.onopen = () => {
			opened = true;
			ws.send(JSON.stringify({ t: "open", cmd: o.cmd }));
			if (o.stdin !== undefined) touched = true;
			void pumpStdin(ws, o.stdin);
		};
		ws.onmessage = (event: MessageEvent) => {
			if (typeof event.data !== "string") return onData(out, event.data);
			const control = decodeControl(event.data);
			if (control?.t === "exit") finish({ kind: "done", code: control.code });
			else if (control?.t === "error") failed(relayFailureFromError(control));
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
	let attempt = await dialOnce(o, headers);
	if (attempt.kind === "restart") {
		await Bun.sleep(o.restartRetryMs ?? RESTART_RETRY_MS);
		attempt = await dialOnce(o, headers);
	}
	const done: Attempt & { kind: "done" } =
		attempt.kind === "restart"
			? { kind: "done", code: RELAY_FAILED, failure: { kind: "closed", code: RELAY_RESTART } }
			: attempt;
	if (done.failure !== undefined) o.err(new TextEncoder().encode(relayFailureLine(done.failure)));
	return done.code;
}
