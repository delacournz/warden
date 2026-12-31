import { selfCommand } from "../self-command";
import type { AutoUpdater } from "./auto-update";
import { type Channel, type ChannelSpawn, type ChannelTableOptions, createChannelTable } from "./channels";
import { createDirect, type DirectOptions } from "./direct-listen";
import type { GoldenBuilder } from "./golden-builder";
import { pacer, type Sleep } from "./relay-flow";
import {
	CHECK_CAP,
	DIRECT_CAP,
	decodeControl,
	decodeData,
	encodeControl,
	encodeData,
	GOLDEN_CAP,
	HOST_CAPS,
	RELAY_CLOSE,
	RELAY_PROTO,
	type RelayCloseCode,
	type RelayControl,
	type RelayOwner,
	type RelayPolicy,
	STREAM,
	UPDATE_CAP,
} from "./relay-protocol";
import { nextStatDelayMs, type StatReading } from "./stat";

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

export {
	bunChannel,
	type ChannelProc,
	type ChannelSpawn,
	channelCommand,
	DRAIN_GRACE_MS,
	openProblem,
} from "./channels";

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
	stat?: () => Promise<StatReading>;
	onStatSent?: () => void;
	/** a `policy` the codec accepted (an invalid one never reaches here) */
	onPolicy?: (policy: RelayPolicy) => void;
	schedule?: Schedule;
	/** `Math.random`-like: stat jitter and redial jitter */
	random?: () => number;
	log?: (line: string) => void;
	/** a command refused before it ran, over the relay or the tailnet */
	onRefused?: ChannelTableOptions["onRefused"];
	/** after a channel's leader exits, how long its output may drain (default {@link DRAIN_GRACE_MS}) */
	drainGraceMs?: number;
	/** the poll while a channel's output waits for leave to be sent (default `Bun.sleep`) */
	poll?: Sleep;
	/** serve laptops over the tailnet when the policy says so (left out: this uplink never does, nor says it can) */
	direct?: DirectOptions;
	/** replaces this warden when nobody uses the runner (left out: the uplink does not say it can) */
	updater?: AutoUpdater;
	/** builds the golden simulators the web app asks for (left out: the uplink does not say it can) */
	goldens?: Pick<GoldenBuilder, "connected" | "disconnected" | "list" | "build">;
	/** aborting closes the uplink (1000) and ends its channels */
	signal?: AbortSignal;
};

export function uplinkUrl(relayUrl: string): string {
	return `${relayUrl.replace(/\/+$/, "")}/v1/hosts/uplink`;
}

/** How long a stopped uplink waits for the relay to answer its close. */
const STOP_GRACE_MS = 2_000;

/** How one connection ended: the relay's close code, or a relay too old to talk to. */
export type UplinkEnd = { kind: "closed"; code: number } | { kind: "old-relay"; proto: number };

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
	const { updater, goldens } = o;
	/** one for the socket, which every channel shares */
	const pace = pacer();
	const table = createChannelTable({
		self: o.self ?? selfCommand(),
		env: o.env,
		organizationId: o.organizationId,
		...(o.spawn ? { spawn: o.spawn } : {}),
		...(o.drainGraceMs !== undefined ? { drainGraceMs: o.drainGraceMs } : {}),
		...(o.poll ? { poll: o.poll } : {}),
		closed: () => (updater?.installing() ? "this runner is updating warden, try again in a minute" : undefined),
		...(o.onRefused ? { onRefused: o.onRefused } : {}),
		onStart: (word) => {
			if (word === "claim") updater?.claimed();
		},
	});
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

	const direct = o.direct
		? createDirect({ ...o.direct, table, control, schedule, ...(o.log ? { log: o.log } : {}) })
		: undefined;

	/** False when the figures it sent are the last ones again, or there were none to send. */
	const sendStat = async (): Promise<boolean> => {
		if (!o.stat) return true;
		try {
			const { stat, fresh } = await o.stat();
			if (!open) return false;
			control(stat);
			o.onStatSent?.();
			return fresh;
		} catch (e) {
			o.log?.(`stat skipped: ${e instanceof Error ? e.message : String(e)}`);
			return false;
		}
	};

	const beat = async () => {
		cancelStat = undefined;
		if (!open) return;
		await sendStat();
		if (open) cancelStat = schedule(() => void beat(), nextStatDelayMs(random));
	};

	/** The check running now: one that arrives meanwhile gets the same answer, so asking often costs one measurement. */
	let checking: Promise<boolean> | undefined;
	/** `checked` comes after what was found, and also when a reading failed: the relay is waiting for it. */
	const onCheck = async (id: number) => {
		checking ??= Promise.allSettled([sendStat(), direct?.check() ?? true])
			.then((parts) => parts.every((part) => part.status === "fulfilled" && part.value))
			.finally(() => {
				checking = undefined;
			});
		control({ t: "checked", id, fresh: await checking });
	};

	const start = (ch: number, owner: RelayOwner, cmd: readonly string[]) => {
		try {
			const channel = table.start({
				owner,
				cmd,
				link: { ch, send, open: () => open, backlog: () => socket.bufferedAmount(), pace },
				onExit: (code) => {
					if (channels.get(ch) === channel) channels.delete(ch);
					control({ t: "exit", ch, code });
				},
			});
			channels.set(ch, channel);
		} catch (e) {
			o.log?.(`channel ${ch} did not start: ${e instanceof Error ? e.message : String(e)}`);
			control({ t: "exit", ch, code: 255 });
		}
	};

	const onOpen = (ch: number | undefined, owner: RelayOwner | undefined, cmd: readonly string[]) => {
		if (ch === undefined) return;
		if (channels.has(ch)) {
			o.log?.(`open on live channel ${ch} dropped`);
			return;
		}
		const problem = table.refusal(owner, cmd);
		if (problem !== undefined || owner === undefined) {
			refuse(ch, problem ?? "refused");
			return;
		}
		start(ch, owner, cmd);
	};

	const channelOf = (ch: number | undefined) => (ch === undefined ? undefined : channels.get(ch));

	const onControl = (frame: RelayControl) => {
		if (frame.t === "open") onOpen(frame.ch, frame.owner, frame.cmd);
		else if (frame.t === "eof") channelOf(frame.ch)?.eof();
		// the relay ended this channel (caller gone, runner paused)
		else if (frame.t === "exit") channelOf(frame.ch)?.end();
		else if (frame.t === "flow") channelOf(frame.ch)?.hold(!frame.send);
		else if (frame.t === "policy") {
			o.onPolicy?.(frame);
			direct?.policy(frame);
			updater?.policy(frame);
		} else if (frame.t === "update-now") updater?.updateNow();
		else if (frame.t === "check-now") void onCheck(frame.id);
		else if (frame.t === "golden-list") goldens?.list();
		else if (frame.t === "golden-build") goldens?.build(frame.profile);
		else if (frame.t === "direct-grant" || frame.t === "direct-deny" || frame.t === "direct-end") direct?.frame(frame);
		else if (frame.t === "hello") {
			updater?.proven();
			o.log?.(`relay speaks protocol ${frame.proto}`);
		}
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
		void channels.get(data.ch)?.write(data.payload);
	};

	return new Promise((resolve) => {
		let done = false;
		let cancelGrace: (() => void) | undefined;
		const finish = (code: number) => {
			if (done) return;
			done = true;
			open = false;
			cancelGrace?.();
			cancelStat?.();
			cancelStat = undefined;
			o.signal?.removeEventListener("abort", onAbort);
			direct?.close();
			updater?.disconnected();
			goldens?.disconnected();
			table.endAll();
			channels.clear();
			resolve(ending ?? { kind: "closed", code });
		};
		const onAbort = () => {
			// before `close`, which may answer at once; a relay that is gone never does
			cancelGrace = schedule(() => finish(1000), STOP_GRACE_MS);
			socket.close(1000, "stopped");
		};
		o.signal?.addEventListener("abort", onAbort, { once: true });
		socket.on({
			open: () => {
				if (done) return;
				open = true;
				o.log?.(`uplink to ${new URL(o.relayUrl).host} open`);
				control({
					t: "hello",
					proto: RELAY_PROTO,
					...o.hello,
					caps: [
						...HOST_CAPS,
						CHECK_CAP,
						...(direct ? [DIRECT_CAP] : []),
						...(updater ? [UPDATE_CAP] : []),
						...(goldens ? [GOLDEN_CAP] : []),
					],
				});
				updater?.connected({ send: control, commands: table.commands });
				goldens?.connected(control);
				direct?.start();
				void beat();
			},
			message: (data) => {
				if (done) return;
				if (typeof data === "string") onText(data);
				else onBinary(data);
			},
			close: finish,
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

/** Resolves when `signal` aborts; never without one. */
function aborted(signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) resolve();
		else signal?.addEventListener("abort", () => resolve(), { once: true });
	});
}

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
	const stop = aborted(o.signal);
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
		await Promise.race([sleep(wait), stop]);
		if (stopped()) return { kind: "stopped" };
		delay = Math.min(delay * 2, MAX_DELAY_MS);
	}
}
