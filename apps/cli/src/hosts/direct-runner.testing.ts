import type { ChannelProc, ChannelSpawn } from "./channels";
import type { DirectState } from "./direct-listen";
import { bunListen, type Listen } from "./direct-server";
import { decodeControl, encodeControl, type RelayControl, type RelayDirect, type RelayPolicy } from "./relay-protocol";
import type { TailnetLookup } from "./tailscale";
import { serveUplink, type UplinkSocket } from "./uplink";

export const ORG = "org-1";
export const IP = "100.101.102.103";
export const TICKET = `wdt_${"a".repeat(43)}`;
export const owner = { machineId: "m-a", user: "u-a", org: ORG };
export const enc = new TextEncoder();
export const dec = new TextDecoder();
export const cleanups: (() => void)[] = [];

export async function until<T>(what: string, read: () => T | undefined | false): Promise<T> {
	for (let i = 0; i < 300; i++) {
		const v = read();
		if (v !== undefined && v !== false) return v;
		await Bun.sleep(5);
	}
	throw new Error(`never happened: ${what}`);
}

type Proc = {
	argv: readonly string[];
	env: Record<string, string | undefined>;
	stdin: string[];
	stdinBytes: number;
	ended: boolean;
	kills: number;
	/** unset = stdin is read at once */
	gate?: Promise<void>;
	print: (text: string | Uint8Array) => void;
	exit: (code: number) => void;
};

function spawner(gate?: Promise<void>) {
	const procs: Proc[] = [];
	const spawn: ChannelSpawn = (argv, env) => {
		let settle: (code: number) => void = () => {};
		const exited = new Promise<number>((r) => {
			settle = r;
		});
		let out: ReadableStreamDefaultController<Uint8Array> | undefined;
		const stdout = new ReadableStream<Uint8Array>({
			start: (c) => {
				out = c;
			},
		});
		const proc: Proc = {
			argv,
			env,
			stdin: [],
			stdinBytes: 0,
			ended: false,
			kills: 0,
			print: (text) => out?.enqueue(typeof text === "string" ? enc.encode(text) : text),
			exit: (code) => {
				try {
					out?.close();
				} catch {
					// closed already
				}
				settle(code);
			},
		};
		procs.push(proc);
		const channel: ChannelProc = {
			write: (chunk) => {
				proc.stdinBytes += chunk.byteLength;
				if (chunk.byteLength < 1000) proc.stdin.push(dec.decode(chunk));
				return gate;
			},
			end: () => {
				proc.ended = true;
			},
			kill: () => {
				proc.kills += 1;
				proc.exit(143);
			},
			stdout,
			stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
			exited,
		};
		return channel;
	};
	return { spawn, procs };
}

type Setup = {
	lookup?: TailnetLookup;
	/** the address the server thinks a laptop comes from */
	peer?: string;
	network?: "tailnet";
	portTaken?: boolean;
	gate?: Promise<void>;
};

/** A real uplink and a real WebSocket server; only the address it binds is swapped for loopback. */
export function runner(setup: Setup = {}) {
	const up: (string | Uint8Array)[] = [];
	const logs: string[] = [];
	const states: DirectState[] = [];
	const binds: { hostname: string; port: number }[] = [];
	const timers: { fn: () => void; ms: number; live: boolean }[] = [];
	let handlers: Parameters<UplinkSocket["on"]>[0] | undefined;
	let port = 0;
	let doors = 0;
	const net = {
		lookup: setup.lookup ?? ({ kind: "up", ip: IP } as TailnetLookup),
		portTaken: setup.portTaken ?? false,
		clock: 1_000,
	};
	const peer = setup.peer ?? "100.70.0.1";
	const listen: Listen = (o) => {
		binds.push({ hostname: o.hostname, port: o.port });
		if (net.portTaken) throw new Error("EADDRINUSE");
		const listening = bunListen({
			...o,
			hostname: "127.0.0.1",
			port: 0,
			admit: (r) => o.admit({ ...r, peer }),
			opened: (s, d) => o.opened(s, { ...d, peer }),
		});
		port = listening.port;
		doors += 1;
		const stop = () => {
			doors -= 1;
			listening.stop();
		};
		return { port, stop };
	};
	const { spawn, procs } = spawner(setup.gate);
	const socket: UplinkSocket = {
		send: (f) => up.push(f),
		bufferedAmount: () => 0,
		close: (code) => handlers?.close(code),
		on: (h) => {
			handlers = h;
		},
	};
	const done = serveUplink({
		relayUrl: "wss://relay.test",
		hostToken: "whc_secret",
		organizationId: ORG,
		env: {},
		hello: { version: "1", os: "darwin", arch: "arm64" },
		self: ["warden"],
		spawn,
		connect: () => socket,
		drainGraceMs: 20,
		log: (l) => logs.push(l),
		schedule: (fn, ms) => {
			const t = { fn, ms, live: true };
			timers.push(t);
			return () => {
				t.live = false;
			};
		},
		direct: {
			port: 47_600,
			lookup: async () => net.lookup,
			listen,
			now: () => net.clock,
			onState: (s) => states.push(s),
		},
	});
	const relay = (frame: RelayControl) => handlers?.message(encodeControl(frame));
	const policy = (network?: "tailnet"): RelayPolicy => ({
		t: "policy",
		maxDevices: null,
		maxMemPct: null,
		maxCpuPct: null,
		exclusive: false,
		...(network ? { network } : {}),
	});
	const sent = () => up.filter((f): f is string => typeof f === "string").map((f) => decodeControl(f));
	const sentOf = <T extends RelayDirect["t"]>(t: T) =>
		sent().filter((f): f is Extract<RelayDirect, { t: T }> => f?.t === t);
	const h = {
		up,
		logs,
		states,
		binds,
		procs,
		net,
		done,
		relay,
		sent,
		sentOf,
		doors: () => doors,
		setNetwork: (n?: "tailnet") => relay(policy(n)),
		drop: () => handlers?.close(1006),
		/** fire every live timer of that length */
		fire: (ms: number) => {
			for (const t of timers.filter((x) => x.live && x.ms === ms)) {
				t.live = false;
				t.fn();
			}
		},
		/** where the swapped server listens, for a dial that was given the tailnet address */
		loopback: () => `ws://127.0.0.1:${port}`,
		status: async (headers: Record<string, string>, path = "/v1/direct") =>
			(
				await fetch(`http://127.0.0.1:${port}${path}`, {
					headers: {
						Connection: "Upgrade",
						Upgrade: "websocket",
						"Sec-WebSocket-Version": "13",
						"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
						...headers,
					},
				})
			).status,
	};
	handlers?.open();
	if (setup.network) h.setNetwork(setup.network);
	cleanups.push(() => handlers?.close(1000));
	return h;
}
