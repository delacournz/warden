import { afterEach, describe, expect, test } from "bun:test";
import type { DirectTicket } from "../remote/api.types";
import { type DirectDialOptions, dialDirect, dialRunner, directTarget } from "./direct-dial";
import { cleanups, dec, enc, IP, owner, runner, TICKET, until } from "./direct-runner.testing";
import type { Minted } from "./direct-tickets";
import { type DialEnd, RELAY_FAILED, type RelayFailure, StdinFeed } from "./relay-dial";
import { decodeControl, decodeData, encodeControl, encodeData, type RelayControl, STREAM } from "./relay-protocol";
import type { TailnetLookup } from "./tailscale";

afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

const OTHER = `wdt_${"b".repeat(43)}`;
const ticket = (o: Partial<DirectTicket> = {}): DirectTicket => ({
	ticket: TICKET,
	expiresAt: 300_000,
	directUrl: `ws://${IP}:47600`,
	...o,
});

/** What the runner's end does once the laptop's `open` is in. `silent` never opens; `closed` fails to connect. */
type Play = (s: { say: (f: RelayControl) => void; print: (t: string) => void; close: (code: number) => void }) => void;
type Script = "silent" | "closed" | Play;

const error =
	(code: Extract<RelayControl, { t: "error" }>["code"]): Script =>
	(s) =>
		s.say({ t: "error", code, message: `runner says ${code}` });
const runs =
	(code: number): Play =>
	(s) => {
		s.say({ t: "flow", send: false });
		s.say({ t: "flow", send: true });
		s.print("hi");
		// after the stdin the go-ahead let through
		setTimeout(() => s.say({ t: "exit", code }), 5);
	};

function harness(o: {
	scripts?: Script[];
	cached?: DirectTicket;
	mints?: Minted[];
	lookup?: TailnetLookup;
	stdin?: string;
	pingMs?: number;
}) {
	const scripts = [...(o.scripts ?? [])];
	const mints = [...(o.mints ?? [])];
	const connects: { url: string; headers: Record<string, string> }[] = [];
	const got: { stdin: string[]; eof: number }[] = [];
	const out: string[] = [];
	const settles: number[] = [];
	const count = { drops: 0, mints: 0, lookups: 0, pings: 0 };
	const connect = (url: string, headers: Record<string, string>): WebSocket => {
		connects.push({ url, headers });
		const script = scripts.shift() ?? "silent";
		const seen = { stdin: [] as string[], eof: 0 };
		got.push(seen);
		const ws = {
			readyState: 0,
			binaryType: "",
			bufferedAmount: 0,
			onopen: () => {},
			onmessage: (_: { data: unknown }) => {},
			onerror: () => {},
			onclose: (_: { code: number }) => {},
			close: () => {
				ws.readyState = 3;
			},
			// a runner that is gone: nothing ever comes back
			ping: () => {
				count.pings += 1;
			},
			addEventListener: () => {},
			send: (data: string | Uint8Array) => {
				if (typeof data !== "string") {
					seen.stdin.push(dec.decode(decodeData(data)?.payload));
					return;
				}
				const frame = decodeControl(data);
				if (frame?.t === "eof") seen.eof += 1;
				if (frame?.t !== "open" || typeof script === "string") return;
				queueMicrotask(() =>
					script({
						say: (f) => ws.onmessage({ data: encodeControl(f) }),
						print: (t) => ws.onmessage({ data: encodeData(STREAM.stdout, 0, enc.encode(t)).slice().buffer }),
						close: (code) => ws.onclose({ code }),
					})
				);
			},
		};
		queueMicrotask(() => {
			if (script === "silent") return;
			if (script === "closed") {
				ws.onerror();
				return;
			}
			ws.readyState = 1;
			ws.onopen();
		});
		return ws as unknown as WebSocket;
	};
	const options: DirectDialOptions = {
		cmd: ["warden", "ls"],
		out: (c) => out.push(dec.decode(c)),
		err: (c) => out.push(dec.decode(c)),
		connect,
		openTimeoutMs: 20,
		...(o.pingMs !== undefined ? { pingMs: o.pingMs } : {}),
		sleep: () => Bun.sleep(1),
		settle: async (ms) => settles.push(ms),
		lookup: async () => {
			count.lookups += 1;
			return o.lookup ?? { kind: "up", ip: "100.64.0.2" };
		},
		tickets: {
			cached: () => o.cached,
			mint: async () => {
				count.mints += 1;
				return mints.shift() ?? { kind: "failed", failure: { kind: "ticket", why: "none left" } };
			},
			drop: () => {
				count.drops += 1;
			},
		},
	};
	const feed = new StdinFeed(o.stdin === undefined ? undefined : new Blob([o.stdin]).stream());
	return { connects, got, out, settles, count, options, feed, run: () => dialDirect(options, feed) };
}

const minted = (o?: Partial<DirectTicket>): Minted => ({ kind: "ticket", ticket: ticket(o) });

describe("directTarget", () => {
	test("a tailnet address and port", () => {
		expect(directTarget(`ws://${IP}:47600`)).toEqual({ url: `ws://${IP}:47600/v1/direct`, port: 47_600 });
	});

	test.each([
		"ws://8.8.8.8:47600",
		"ws://192.168.1.4:47600",
		"ws://127.0.0.1:47600",
		"ws://100.128.0.1:47600",
		"ws://runner.tail.ts.net:47600",
		`ws://${IP}`,
		`ws://${IP}:47600/x`,
		`ws://${IP}:47600@evil.test`,
		`ws://a@${IP}:47600`,
		`ws://${IP}:47600?x`,
		`wss://${IP}:47600`,
		`http://${IP}:47600`,
		`${IP}:47600`,
		"",
	])("refuses %j, and nothing is sent", async (directUrl) => {
		expect(directTarget(directUrl)).toBeUndefined();
		const h = harness({ mints: [minted({ directUrl })] });
		expect(await h.run()).toMatchObject({ failure: { kind: "bad-direct-url" } });
		expect(h.connects).toEqual([]);
		expect(h.count.drops).toBe(1);
	});
});

describe("dialDirect", () => {
	test("runs with the ticket and nothing else; stdin waits for the go-ahead", async () => {
		const h = harness({ mints: [minted()], scripts: [runs(7)], stdin: "input" });
		expect(await h.run()).toMatchObject({ kind: "ended", code: 7 });
		expect(h.connects).toEqual([{ url: `ws://${IP}:47600/v1/direct`, headers: { Authorization: `Bearer ${TICKET}` } }]);
		expect(h.got).toEqual([{ stdin: ["input"], eof: 1 }]);
		expect(h.out).toEqual(["hi"]);
	});

	test("stdin waits even when the runner never says to", async () => {
		const early: number[] = [];
		const quiet: Script = (s) => {
			setTimeout(() => {
				early.push(h.got[0]?.stdin.length ?? -1, h.got[0]?.eof ?? -1);
				runs(0)(s);
			}, 15);
		};
		const h = harness({ mints: [minted()], scripts: [quiet], stdin: "input" });
		expect(await h.run()).toMatchObject({ code: 0 });
		expect(early).toEqual([0, 0]);
		expect(h.got).toEqual([{ stdin: ["input"], eof: 1 }]);
	});

	test("a kept ticket needs no call to the API", async () => {
		const h = harness({ cached: ticket(), scripts: [runs(0)] });
		expect(await h.run()).toMatchObject({ code: 0 });
		expect(h.count.mints).toBe(0);
	});

	test.each([{ kind: "down" }, { kind: "not-installed" }, { kind: "unknown" }] as TailnetLookup[])(
		"this computer's Tailscale %j: the ticket is not sent",
		async (lookup) => {
			const h = harness({ cached: ticket(), lookup, scripts: [runs(0)] });
			expect(await h.run()).toMatchObject({ code: RELAY_FAILED, failure: { kind: "tailnet-down" } });
			expect(h.connects).toEqual([]);
		}
	);

	test("a kept ticket the runner refuses is replaced once, and stdin is not lost", async () => {
		const h = harness({
			cached: ticket(),
			mints: [minted({ ticket: OTHER })],
			scripts: [error("HOST_AUTH"), runs(0)],
			stdin: "input",
		});
		expect(await h.run()).toMatchObject({ code: 0 });
		expect(h.connects.map((c) => c.headers.Authorization)).toEqual([`Bearer ${TICKET}`, `Bearer ${OTHER}`]);
		expect(h.got.map((g) => g.stdin)).toEqual([[], ["input"]]);
		expect(h.count.drops).toBe(1);
	});

	test("a fresh ticket refused is final, and does not send the member to warden login", async () => {
		const h = harness({ mints: [minted()], scripts: [error("HOST_AUTH")] });
		expect(await h.run()).toMatchObject({ failure: { kind: "runner" } });
		expect(h.connects).toHaveLength(1);
	});

	test("a kept ticket with an old address: a new one says where", async () => {
		const h = harness({
			cached: ticket(),
			mints: [minted({ directUrl: "ws://100.64.0.99:47600" })],
			scripts: ["silent", runs(0)],
		});
		expect(await h.run()).toMatchObject({ code: 0 });
		expect(h.connects[1]?.url).toBe("ws://100.64.0.99:47600/v1/direct");
	});

	test("an address that never answered is not waited on twice", async () => {
		const h = harness({ cached: ticket(), mints: [minted()], scripts: ["silent", "silent"] });
		expect(await h.run()).toMatchObject({ failure: { kind: "tailnet-unreachable", port: 47_600 }, untouched: true });
		expect(h.connects).toHaveLength(1);
	});

	test("a closed door (the runner is reconnecting) is tried once more after a pause", async () => {
		const h = harness({ mints: [minted(), minted()], scripts: ["closed", runs(0)] });
		expect(await h.run()).toMatchObject({ code: 0 });
		expect(h.settles).toEqual([3000]);
		const twice = harness({ mints: [minted(), minted()], scripts: ["closed", "closed"] });
		expect(await twice.run()).toMatchObject({ failure: { kind: "tailnet-unreachable" } });
		expect(twice.connects).toHaveLength(2);
	});

	test("RELAY before the command started is tried once more with the same ticket", async () => {
		const h = harness({ mints: [minted()], scripts: [error("RELAY"), runs(0)], stdin: "input" });
		expect(await h.run()).toMatchObject({ code: 0 });
		expect(h.count).toMatchObject({ mints: 1, drops: 0 });
		expect(h.got.map((g) => g.stdin)).toEqual([[], ["input"]]);
		const twice = harness({ mints: [minted()], scripts: [error("RELAY"), error("RELAY")] });
		expect(await twice.run()).toMatchObject({ failure: { kind: "runner", message: "runner says RELAY" } });
	});

	test("nothing is run twice: after the go-ahead, or a close that may have cut it off, the dial is final", async () => {
		const goAhead: Script = (s) => {
			s.say({ t: "flow", send: true });
			s.say({ t: "error", code: "RELAY", message: "the uplink dropped" });
		};
		const cut: Script = (s) => s.close(1006);
		for (const script of [goAhead, cut]) {
			const h = harness({ mints: [minted(), minted()], scripts: [script, runs(0)] });
			expect(await h.run()).toMatchObject({ failure: { kind: "runner" }, untouched: false });
			expect(h.connects).toHaveLength(1);
		}
	});

	test.each([
		["HOST_PAUSED", "paused"],
		["HOST_ACCESS_REMOVED", "no-access"],
	] as const)("%s ends it, and the ticket is dropped", async (code, kind) => {
		const h = harness({ cached: ticket(), scripts: [error(code)] });
		expect(await h.run()).toMatchObject({ code: RELAY_FAILED, failure: { kind } });
		expect(h.count).toMatchObject({ drops: 1, mints: 0 });
	});

	test("a runner that is only just gone from the API is asked for once more", async () => {
		const gone: Minted = { kind: "unavailable", failure: { kind: "offline" } };
		const h = harness({ mints: [gone, minted()], scripts: [runs(0)] });
		expect(await h.run()).toMatchObject({ code: 0 });
		expect(h.settles).toHaveLength(1);
		expect(await harness({ mints: [gone, gone] }).run()).toMatchObject({ failure: { kind: "offline" } });
	});

	test("back on the relay: says so, dials nothing", async () => {
		const h = harness({ mints: [{ kind: "not-direct" }] });
		expect(await h.run()).toEqual({ kind: "not-direct" });
		expect(h.connects).toEqual([]);
	});
});

describe("a runner that vanishes without closing", () => {
	const vanished: RelayFailure = {
		kind: "runner",
		message: "it stopped answering before the command ended: try again",
	};

	test("mid-command: the dial ends, and is not made again", async () => {
		const starts: Play = (s) => s.say({ t: "flow", send: true });
		const h = harness({ scripts: [starts], mints: [minted()], pingMs: 2 });
		expect(await h.run()).toEqual({ kind: "ended", code: RELAY_FAILED, failure: vanished, untouched: false });
		expect(h.connects).toHaveLength(1);
		const { pings } = h.count;
		await Bun.sleep(20);
		expect(h.count.pings).toBe(pings);
	});

	test("before its go-ahead: the command may have started all the same", async () => {
		const h = harness({ scripts: [() => {}], mints: [minted()], pingMs: 2 });
		expect(await h.run()).toMatchObject({ failure: vanished, untouched: false });
		expect(h.connects).toHaveLength(1);
	});

	test("output counts as an answer", async () => {
		const prints: Play = (s) => {
			s.say({ t: "flow", send: true });
			const timer = setInterval(() => s.print("."), 5);
			setTimeout(() => {
				clearInterval(timer);
				s.say({ t: "exit", code: 0 });
			}, 400);
		};
		const h = harness({ scripts: [prints], mints: [minted()], pingMs: 20 });
		expect(await h.run()).toMatchObject({ code: 0 });
	});
});

describe("dialRunner", () => {
	const ran: DialEnd = { code: 0, untouched: false };
	const turned = (untouched: boolean): DialEnd => ({ code: RELAY_FAILED, failure: { kind: "direct-only" }, untouched });
	async function route(network: "any" | "tailnet", relay: DialEnd, direct: Awaited<ReturnType<typeof dialDirect>>) {
		const steps: string[] = [];
		const end = await dialRunner({
			network,
			relay: async () => {
				steps.push("relay");
				return relay;
			},
			direct: async () => {
				steps.push("direct");
				return direct;
			},
			learned: (n) => steps.push(`learned ${n ?? "any"}`),
		});
		return { steps, end };
	}
	const down = { kind: "ended", code: RELAY_FAILED, failure: { kind: "tailnet-down" }, untouched: true } as const;

	test("Tailscale only: the relay is never dialled, not even when the tailnet fails", async () => {
		expect((await route("tailnet", ran, { kind: "ended", ...ran })).steps).toEqual(["direct"]);
		const failed = await route("tailnet", ran, down);
		expect(failed.steps).toEqual(["direct"]);
		expect(failed.end.failure).toEqual({ kind: "tailnet-down" });
	});

	test("turned off again: the API's word sends it back to the relay", async () => {
		const r = await route("tailnet", ran, { kind: "not-direct" });
		expect(r.steps).toEqual(["direct", "learned any", "relay"]);
		expect(r.end).toEqual(ran);
	});

	test("turned on: the relay's word sends it direct, unless the command may have run", async () => {
		expect((await route("any", turned(true), { kind: "ended", ...ran })).steps).toEqual([
			"relay",
			"learned tailnet",
			"direct",
		]);
		const mid = await route("any", turned(false), { kind: "ended", ...ran });
		expect(mid.steps).toEqual(["relay", "learned tailnet"]);
		expect(mid.end.failure).toEqual({ kind: "direct-only" });
	});

	test("the relay and the API disagreeing ends; it never loops", async () => {
		const r = await route("any", turned(true), { kind: "not-direct" });
		expect(r.steps).toEqual(["relay", "learned tailnet", "direct", "learned any"]);
		expect(r.end.failure).toEqual({ kind: "direct-only" });
	});
});

describe("a laptop and a runner, over a real socket", () => {
	async function pair(stdin?: string, pingMs?: number) {
		const h = runner({ network: "tailnet" });
		await until("the door opens", () => h.doors() === 1);
		const out: string[] = [];
		const end = dialDirect(
			{
				cmd: ["warden", "ls"],
				out: (c) => out.push(dec.decode(c)),
				err: (c) => out.push(dec.decode(c)),
				lookup: async () => ({ kind: "up", ip: "100.64.0.2" }),
				settle: async () => {},
				...(pingMs !== undefined ? { pingMs } : {}),
				tickets: { cached: () => ticket(), mint: async () => ({ kind: "not-direct" }), drop: () => {} },
				// only the address is swapped: this machine does not hold the runner's
				connect: (url, headers) => new WebSocket(url.replace(`ws://${IP}:47600`, h.loopback()), { headers }),
			},
			new StdinFeed(stdin === undefined ? undefined : new Blob([stdin]).stream())
		);
		const check = await until("the relay is asked", () => h.sentOf("direct-check")[0]);
		return { h, out, end, check };
	}

	test("nothing runs and no stdin moves until the relay grants; then stdin, output and the exit code", async () => {
		const { h, out, end, check } = await pair("some input");
		expect(check).toMatchObject({ ticket: TICKET });
		await Bun.sleep(30);
		expect(h.procs).toEqual([]);
		h.relay({ t: "direct-grant", id: check.id, owner });
		const proc = await until("the command starts", () => h.procs[0]);
		await until("stdin arrives and ends", () => proc.stdin.join("") === "some input" && proc.ended);
		proc.print("output");
		await until("output arrives", () => out.join("") === "output");
		proc.exit(3);
		expect(await end).toMatchObject({ kind: "ended", code: 3 });
		expect(h.logs.join("\n")).not.toContain("wdt_");
	});

	test("a command that prints nothing for long is kept while the runner answers pings", async () => {
		const { h, end, check } = await pair(undefined, 20);
		h.relay({ t: "direct-grant", id: check.id, owner });
		const proc = await until("the command starts", () => h.procs[0]);
		await Bun.sleep(400);
		proc.exit(0);
		expect(await end).toMatchObject({ kind: "ended", code: 0 });
	});

	test("a pause while it runs ends the command there and says why here", async () => {
		const { h, end, check } = await pair();
		h.relay({ t: "direct-grant", id: check.id, owner });
		const proc = await until("the command starts", () => h.procs[0]);
		h.relay({ t: "direct-end", id: check.id, code: "HOST_PAUSED" });
		expect(await end).toMatchObject({ code: RELAY_FAILED, failure: { kind: "paused" }, untouched: false });
		await until("the command is ended", () => proc.kills > 0);
	});

	test("a refused ticket whose runner is back on the relay hands over with nothing run", async () => {
		const { h, end, check } = await pair("some input");
		h.relay({ t: "direct-deny", id: check.id, code: "HOST_AUTH" });
		expect(await end).toEqual({ kind: "not-direct" });
		expect(h.procs).toEqual([]);
	});
});
