import { afterEach, describe, expect, test } from "bun:test";
import type { ChannelProc, ChannelSpawn } from "./channels";
import type { DirectState } from "./direct-listen";
import { directWord } from "./direct-listen";
import { bunListen, type Listen } from "./direct-server";
import {
	DIRECT_CAP,
	decodeControl,
	decodeData,
	encodeControl,
	encodeData,
	RELAY_LIMITS,
	type RelayControl,
	type RelayDirect,
	type RelayPolicy,
	STREAM,
} from "./relay-protocol";
import type { TailnetLookup } from "./tailscale";
import { serveUplink, type UplinkSocket } from "./uplink";

const ORG = "org-1";
const IP = "100.101.102.103";
const TICKET = `wdt_${"a".repeat(43)}`;
const owner = { machineId: "m-a", user: "u-a", org: ORG };
const enc = new TextEncoder();
const dec = new TextDecoder();
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

async function until<T>(what: string, read: () => T | undefined | false): Promise<T> {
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
function runner(setup: Setup = {}) {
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
		dial: (o: { ticket?: string; path?: string; headers?: Record<string, string> } = {}) =>
			laptop(`ws://127.0.0.1:${port}${o.path ?? "/v1/direct"}`, {
				Authorization: `Bearer ${o.ticket ?? TICKET}`,
				...o.headers,
			}),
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

function laptop(url: string, headers: Record<string, string>) {
	const ws = new WebSocket(url, { headers });
	ws.binaryType = "arraybuffer";
	const got: (RelayControl | undefined)[] = [];
	let stdout = "";
	let stderr = "";
	let closed: number | undefined;
	ws.onmessage = (e: MessageEvent) => {
		if (typeof e.data === "string") got.push(decodeControl(e.data));
		else {
			const d = decodeData(new Uint8Array(e.data));
			if (d?.stream === STREAM.stdout) stdout += dec.decode(d.payload);
			if (d?.stream === STREAM.stderr) stderr += dec.decode(d.payload);
		}
	};
	ws.onclose = (e: CloseEvent) => {
		closed = e.code;
	};
	cleanups.push(() => ws.close());
	return {
		got,
		out: () => stdout,
		err: () => stderr,
		closed: () => closed,
		flows: () => got.flatMap((f) => (f?.t === "flow" ? [f.send] : [])),
		ready: () => until("socket open", () => ws.readyState === WebSocket.OPEN),
		control: (f: RelayControl) => ws.send(encodeControl(f)),
		stdin: (b: string | Uint8Array) => ws.send(encodeData(STREAM.stdin, 0, typeof b === "string" ? enc.encode(b) : b)),
		close: () => ws.close(),
	};
}

type Runner = ReturnType<typeof runner>;

async function listening(setup: Setup = {}): Promise<Runner> {
	const h = runner({ network: "tailnet", ...setup });
	await until("the door opens", () => h.doors() === 1);
	return h;
}

/** Dial, open and wait for the runner to ask the relay. */
async function asked(h: Runner, cmd: string[] = ["warden", "ls", "--json"]) {
	const before = h.sentOf("direct-check").length;
	const l = h.dial();
	await l.ready();
	l.control({ t: "open", cmd });
	const check = await until("a check", () => h.sentOf("direct-check")[before]);
	return { l, check };
}

async function granted(h: Runner, cmd?: string[]) {
	const before = h.procs.length;
	const { l, check } = await asked(h, cmd);
	h.relay({ t: "direct-grant", id: check.id, owner });
	const proc = await until("a process", () => h.procs[before]);
	return { l, check, proc };
}

describe("where it listens", () => {
	test("says it can, reports its address, and stays shut until the policy says tailnet", async () => {
		const h = runner();
		await until("the address", () => h.sentOf("direct-ready")[0]);
		const hello = h.sent()[0];
		expect(hello?.t === "hello" && hello.caps).toContain(DIRECT_CAP);
		expect(h.sentOf("direct-ready")).toEqual([{ t: "direct-ready", addr: `${IP}:47600` }]);
		h.setNetwork();
		expect(h.binds).toEqual([]);
		h.setNetwork("tailnet");
		expect(h.binds).toEqual([{ hostname: IP, port: 47_600 }]);
		// a repeated policy changes nothing
		h.setNetwork("tailnet");
		expect(h.binds).toHaveLength(1);
		expect(h.sentOf("direct-ready")).toHaveLength(1);
	});

	test("Tailscale down: null, nothing bound; back up: the next look opens it", async () => {
		const h = runner({ network: "tailnet", lookup: { kind: "down" } });
		await until("a report", () => h.sentOf("direct-ready")[0]);
		expect(h.sentOf("direct-ready")).toEqual([{ t: "direct-ready", addr: null }]);
		expect(h.binds).toEqual([]);
		expect(h.states.at(-1)?.problem).toBe("tailscale-down");
		h.net.lookup = { kind: "up", ip: IP };
		h.fire(30_000);
		await until("the door opens", () => h.doors() === 1);
		expect(h.sentOf("direct-ready").at(-1)?.addr).toBe(`${IP}:47600`);
	});

	test("the address goes: dials end, the door shuts, null; a slow lookup changes nothing", async () => {
		const h = await listening();
		const { l, proc } = await granted(h);
		h.net.lookup = { kind: "unknown" };
		h.fire(30_000);
		await Bun.sleep(20);
		expect(h.doors()).toBe(1);
		expect(proc.kills).toBe(0);
		h.net.lookup = { kind: "down" };
		h.fire(30_000);
		await until("the laptop is told", () => l.closed());
		expect(h.doors()).toBe(0);
		expect(proc.kills).toBeGreaterThan(0);
		expect(h.sentOf("direct-ready").at(-1)?.addr).toBeNull();
	});

	test("a new address: rebinds and reports it", async () => {
		const h = await listening();
		h.net.lookup = { kind: "up", ip: "100.90.0.9" };
		h.fire(30_000);
		await until("a new bind", () => h.binds.length === 2);
		expect(h.binds[1]?.hostname).toBe("100.90.0.9");
		expect(h.doors()).toBe(1);
		expect(h.sentOf("direct-ready").at(-1)?.addr).toBe("100.90.0.9:47600");
	});

	test("port taken: null and a problem, tried again at the next look", async () => {
		const h = runner({ network: "tailnet", portTaken: true });
		await until("a report", () => h.sentOf("direct-ready")[0]);
		expect(h.sentOf("direct-ready").at(-1)?.addr).toBeNull();
		expect(h.states.at(-1)).toEqual({ listening: false, port: 47_600, problem: "cannot-listen" });
		h.net.portTaken = false;
		h.fire(30_000);
		await until("the door opens", () => h.doors() === 1);
		expect(h.states.at(-1)).toEqual({ listening: true, port: 47_600, problem: null });
	});
});

describe("who gets in", () => {
	test.each(["192.168.1.20", "10.0.0.4", "127.0.0.1", "100.128.0.1", "::1", ""])("not a peer at %j", async (peer) => {
		const h = await listening({ peer });
		expect(await h.status({ Authorization: `Bearer ${TICKET}` })).toBe(403);
		expect(h.sentOf("direct-check")).toEqual([]);
	});

	test("only a ticket, only from no web page, only on its path", async () => {
		const h = await listening();
		expect(await h.status({})).toBe(401);
		for (const token of [`wre_${"a".repeat(43)}`, `whc_${"a".repeat(43)}`, "a.session.token", "wdt_short"]) {
			expect(await h.status({ Authorization: `Bearer ${token}` })).toBe(401);
		}
		const good = { Authorization: `Bearer ${TICKET}` };
		expect(await h.status({ ...good, Origin: "https://evil.test" })).toBe(403);
		expect(await h.status(good, "/")).toBe(404);
		expect(h.sentOf("direct-check")).toEqual([]);
	});

	test("one device cannot fill the waiting room", async () => {
		const h = await listening();
		const ls = Array.from({ length: 16 }, () => h.dial());
		await Promise.all(ls.map((l) => l.ready()));
		expect(await h.status({ Authorization: `Bearer ${TICKET}` })).toBe(429);
	});

	test("one device cannot spend the runner's checks", async () => {
		const h = await listening();
		for (let i = 0; i < 300; i++) {
			const { l, check } = await asked(h);
			h.relay({ t: "direct-deny", id: check.id, code: "HOST_AUTH" });
			await until("closed", () => l.closed());
		}
		const over = h.dial();
		await over.ready();
		over.control({ t: "open", cmd: ["ls"] });
		await until("refused", () => over.closed());
		expect(over.got[0]).toMatchObject({ t: "error", code: "RELAY" });
		expect(h.sentOf("direct-check")).toHaveLength(300);
		h.net.clock += 60_000;
		await asked(h);
	}, 30_000);
});

describe("a dial", () => {
	test("nothing runs before the grant; then stdin, output and the exit code, and one report", async () => {
		const h = await listening();
		const { l, check } = await asked(h, ["warden", "claim", "ios"]);
		expect(check).toEqual({ t: "direct-check", id: check.id, ticket: TICKET, word: "claim" });
		l.stdin("early ");
		l.control({ t: "eof" });
		await Bun.sleep(30);
		expect(h.procs).toEqual([]);
		expect(l.flows()).toEqual([false]);
		h.relay({ t: "direct-grant", id: check.id, owner });
		const proc = await until("a process", () => h.procs[0]);
		expect(proc.argv).toEqual([
			"warden",
			"__host-serve",
			"--relay-owner",
			JSON.stringify({ machineId: "m-a", user: "u-a", org: ORG }),
		]);
		expect(proc.env).toMatchObject({
			SSH_ORIGINAL_COMMAND: "warden claim ios",
			WARDEN_CAPACITY: "on",
			WARDEN_STREAM_TAILNET: IP,
		});
		expect(proc.stdin).toEqual(["early "]);
		expect(proc.ended).toBe(true);
		h.net.clock += 250;
		proc.print("hello");
		proc.exit(7);
		await until("closed", () => l.closed());
		expect(l.closed()).toBe(1000);
		expect(l.out()).toBe("hello");
		expect(l.flows()).toEqual([false, true]);
		expect(l.got.at(-1)).toEqual({ t: "exit", code: 7 });
		expect(h.sentOf("direct-closed")).toEqual([
			{ t: "direct-closed", id: check.id, durationMs: 250, bytesToHost: 6, bytesToLaptop: 5, exitCode: 7 },
		]);
	});

	test("denied: the code reaches the laptop, nothing runs, nothing to report", async () => {
		const h = await listening();
		const { l, check } = await asked(h);
		h.relay({ t: "direct-deny", id: check.id, code: "HOST_PAUSED" });
		await until("closed", () => l.closed());
		expect(l.got.filter((f) => f?.t === "error")).toEqual([
			{ t: "error", code: "HOST_PAUSED", message: "this runner is paused" },
		]);
		expect(h.procs).toEqual([]);
		expect(h.sentOf("direct-closed")).toEqual([]);
	});

	test("ended by the relay: the group is killed and it is reported once, with no exit code", async () => {
		const h = await listening();
		const { l, check, proc } = await granted(h);
		h.relay({ t: "direct-end", id: check.id, code: "HOST_ACCESS_REMOVED" });
		await until("closed", () => l.closed());
		await Bun.sleep(30);
		expect(proc.kills).toBeGreaterThan(0);
		expect(l.got.at(-1)).toMatchObject({ t: "error", code: "HOST_ACCESS_REMOVED" });
		expect(h.sentOf("direct-closed")).toMatchObject([{ id: check.id, exitCode: null }]);
	});

	test("the laptop leaves: the command is killed and reported once", async () => {
		const h = await listening();
		const { l, check, proc } = await granted(h);
		l.close();
		await until("a report", () => h.sentOf("direct-closed")[0]);
		await Bun.sleep(30);
		expect(proc.kills).toBeGreaterThan(0);
		expect(h.sentOf("direct-closed")).toMatchObject([{ id: check.id, exitCode: null }]);
	});

	test("no answer in time fails closed, and a grant that comes later is given back", async () => {
		const h = await listening();
		const { l, check } = await asked(h);
		h.fire(10_000);
		await until("closed", () => l.closed());
		expect(l.got.at(-1)).toMatchObject({ t: "error", code: "RELAY" });
		h.relay({ t: "direct-grant", id: check.id, owner });
		expect(h.procs).toEqual([]);
		expect(h.sentOf("direct-closed")).toEqual([
			{ t: "direct-closed", id: check.id, durationMs: 0, bytesToHost: 0, bytesToLaptop: 0, exitCode: null },
		]);
	});

	test("no open in time: closed, the relay is never asked", async () => {
		const h = await listening();
		const l = h.dial();
		await l.ready();
		await Bun.sleep(10);
		h.fire(10_000);
		await until("closed", () => l.closed());
		expect(h.sentOf("direct-check")).toEqual([]);
	});

	test("ids are never used twice", async () => {
		const h = await listening();
		const a = await asked(h);
		a.l.close();
		await until("closed", () => a.l.closed());
		expect((await asked(h)).check.id).toBeGreaterThan(a.check.id);
	});

	test("another org's owner is refused by the runner too", async () => {
		const h = await listening();
		const { l, check } = await asked(h);
		h.relay({ t: "direct-grant", id: check.id, owner: { ...owner, org: "org-2" } });
		await until("closed", () => l.closed());
		expect(h.procs).toEqual([]);
		expect(l.err()).toContain("your organization does not match");
		expect(h.sentOf("direct-closed")).toMatchObject([{ exitCode: 2 }]);
	});

	test("relayed and direct channels share one limit per user", async () => {
		const h = await listening();
		for (let ch = 1; ch <= 7; ch++) h.relay({ t: "open", ch, cmd: ["ls"], owner });
		await granted(h);
		const { l, check } = await asked(h);
		h.relay({ t: "direct-grant", id: check.id, owner });
		await until("closed", () => l.closed());
		expect(l.err()).toContain("8 channels open");
		h.relay({ t: "open", ch: 9, cmd: ["ls"], owner });
		expect(h.sent().at(-1)).toEqual({ t: "exit", ch: 9, code: 2 });
		// a relayed command is not told a tailnet address
		expect(h.procs[0]?.env.WARDEN_STREAM_TAILNET).toBeUndefined();
	});
});

describe("flow", () => {
	test("a command that does not read: the laptop is told to wait, then to go on", async () => {
		let release = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const h = await listening({ gate });
		const { l, proc } = await granted(h);
		await until("released", () => l.flows().at(-1) === true);
		for (let i = 0; i < 3; i++) l.stdin(new Uint8Array(512 * 1024));
		await until("told to wait", () => l.flows().at(-1) === false);
		release();
		await until("told to go on", () => l.flows().at(-1) === true);
		expect(proc.stdinBytes).toBe(3 * 512 * 1024);
	});

	test("the largest frame a laptop cuts an upload into arrives", async () => {
		const h = await listening();
		const { l, proc } = await granted(h);
		const payload = RELAY_LIMITS.maxFrameBytes - 5;
		l.stdin(new Uint8Array(payload));
		await until("the whole frame", () => proc.stdinBytes === payload);
	});

	test("one that keeps sending anyway is ended", async () => {
		const h = await listening({ gate: new Promise<void>(() => {}) });
		const { l, proc } = await granted(h);
		for (let i = 0; i < 20; i++) l.stdin(new Uint8Array(1000 * 1024));
		await until("closed", () => l.closed());
		expect(proc.kills).toBeGreaterThan(0);
		expect(l.got.at(-1)).toMatchObject({ t: "error", code: "RELAY" });
	});

	test("the laptop's own `flow send: false` holds the output", async () => {
		const h = await listening();
		const { l, proc } = await granted(h);
		l.control({ t: "flow", send: false });
		await Bun.sleep(20);
		proc.print("held");
		await Bun.sleep(40);
		expect(l.out()).toBe("");
		l.control({ t: "flow", send: true });
		await until("the output", () => l.out() === "held");
	});
});

describe("fails closed", () => {
	test("the uplink drops: every dial ends and the door shuts", async () => {
		const h = await listening();
		const live = await granted(h);
		const waiting = await asked(h);
		h.drop();
		await h.done;
		await until("both closed", () => live.l.closed() !== undefined && waiting.l.closed() !== undefined);
		expect(live.proc.kills).toBeGreaterThan(0);
		expect(live.l.got.at(-1)).toMatchObject({ t: "error", code: "RELAY" });
		expect(h.doors()).toBe(0);
		expect(h.states.at(-1)?.listening).toBe(false);
	});

	test("Tailscale only turned off: the same, and the address is still reported", async () => {
		const h = await listening();
		const { l, proc } = await granted(h);
		h.setNetwork();
		await until("closed", () => l.closed());
		expect(proc.kills).toBeGreaterThan(0);
		expect(h.doors()).toBe(0);
		expect(h.sentOf("direct-ready").at(-1)?.addr).toBe(`${IP}:47600`);
	});

	test("no log line has the ticket or the address", async () => {
		const h = await listening();
		const { l, proc } = await granted(h);
		proc.exit(0);
		await until("closed", () => l.closed());
		const text = h.logs.join("\n");
		expect(text).toContain("listening on the tailnet");
		expect(text).not.toContain("wdt_");
		expect(text).not.toContain(IP);
		expect(text).not.toContain("100.70.0.1");
	});
});

test.each([
	[["warden", "claim", "ios"], "claim"],
	[["/opt/homebrew/bin/warden", "ls"], "ls"],
	[["warden", "--json"], "warden"],
	[["ls"], "ls"],
	[[], "-"],
	[["a b\tc"], "a_b_c"],
	[["x".repeat(200)], "x".repeat(64)],
])("the audited word of %j", (cmd, word) => {
	expect(directWord(cmd)).toBe(word);
	const check: RelayControl = { t: "direct-check", id: 1, ticket: TICKET, word };
	expect(decodeControl(encodeControl(check))).toEqual(check);
});
