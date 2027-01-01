import { describe, expect, test } from "bun:test";
import { HOST_OWNER_ENV } from "@delacour/warden-core/hosts/registry";
import type { AutoUpdater, UpdateLink } from "./auto-update";
import { SEND_MAX_BYTES } from "./relay-flow";
import {
	CHECK_CAP,
	decodeControl,
	decodeData,
	encodeControl,
	encodeData,
	GOLDEN_CAP,
	HOST_CAPS,
	RELAY_CLOSE,
	RELAY_LIMITS,
	RELAY_PROTO,
	type RelayControl,
	type RelayOwner,
	type RelayPolicy,
	type RelayStat,
	STREAM,
	UPDATE_CAP,
} from "./relay-protocol";
import type { StatReading } from "./stat";
import {
	bunChannel,
	type ChannelProc,
	type ChannelSpawn,
	channelCommand,
	runUplink,
	serveUplink,
	type UplinkEnd,
	type UplinkOptions,
	type UplinkSocket,
	uplinkUrl,
} from "./uplink";

const ORG = "org-1";
const alice: RelayOwner = { machineId: "m-a", user: "u-a", org: ORG };

/** A socket the test drives: what the uplink sent, and the relay's side (open, frames, close). */
function fakeSocket() {
	const sent: (string | Uint8Array)[] = [];
	let handlers: Parameters<UplinkSocket["on"]>[0] | undefined;
	let closed: { code: number; reason: string } | undefined;
	const unsent = { bytes: 0 };
	const socket: UplinkSocket = {
		bufferedAmount: () => unsent.bytes,
		send: (frame) => {
			if (closed === undefined) sent.push(frame);
		},
		close: (code, reason) => {
			if (closed !== undefined) return;
			closed = { code, reason };
			handlers?.close(code);
		},
		on: (h) => {
			handlers = h;
		},
	};
	return {
		socket,
		sent,
		unsent,
		stdoutOn: (ch: number) =>
			sent
				.filter((f): f is Uint8Array => typeof f !== "string")
				.map((f) => decodeData(f))
				.filter((d) => d?.ch === ch && d.stream === STREAM.stdout)
				.map((d) => new TextDecoder().decode(d?.payload))
				.join(""),
		closedBy: () => closed,
		open: () => handlers?.open(),
		control: (frame: RelayControl | object) => handlers?.message(JSON.stringify(frame)),
		data: (ch: number, text: string) => handlers?.message(encodeData(STREAM.stdin, ch, new TextEncoder().encode(text))),
		relayClose: (code: number) => {
			closed = { code, reason: "relay" };
			handlers?.close(code);
		},
		controls: () => sent.filter((f): f is string => typeof f === "string").map((f) => decodeControl(f)),
		stderrOn: (ch: number) =>
			sent
				.filter((f): f is Uint8Array => typeof f !== "string")
				.map((f) => decodeData(f))
				.filter((d) => d?.ch === ch && d.stream === STREAM.stderr)
				.map((d) => new TextDecoder().decode(d?.payload))
				.join(""),
	};
}

/** Timers the test fires by hand. */
function fakeClock() {
	const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
	return {
		timers,
		schedule: (fn: () => void, ms: number) => {
			const t = { ms, fn, cancelled: false };
			timers.push(t);
			return () => {
				t.cancelled = true;
			};
		},
		pending: () => timers.filter((t) => !t.cancelled),
		fireNext: async () => {
			const t = timers.find((x) => !x.cancelled);
			if (t === undefined) throw new Error("no timer");
			t.cancelled = true;
			t.fn();
			await flush();
		},
	};
}

async function flush(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
	await Bun.sleep(0);
}

type StubProc = ChannelProc & {
	argv: readonly string[];
	env: Record<string, string | undefined>;
	writes: string[];
	ended: boolean;
	kills: number;
	exit: (code: number) => void;
	stdoutWrite: (text: string) => void;
};

function spawnStub(o: { throwOn?: (argv: readonly string[]) => boolean } = {}) {
	const procs: StubProc[] = [];
	const spawn: ChannelSpawn = (argv, env) => {
		if (o.throwOn?.(argv)) throw new Error("spawn failed");
		let resolveExit: (code: number) => void = () => undefined;
		const exited = new Promise<number>((r) => {
			resolveExit = r;
		});
		let out: ReadableStreamDefaultController<Uint8Array> | undefined;
		let err: ReadableStreamDefaultController<Uint8Array> | undefined;
		const stdout = new ReadableStream<Uint8Array>({
			start: (c) => {
				out = c;
			},
		});
		const stderr = new ReadableStream<Uint8Array>({
			start: (c) => {
				err = c;
			},
		});
		const proc: StubProc = {
			argv,
			env,
			writes: [],
			ended: false,
			kills: 0,
			write: (chunk) => {
				if (proc.ended) throw new Error("write after end");
				proc.writes.push(new TextDecoder().decode(chunk));
			},
			end: () => {
				if (proc.ended) throw new Error("ended twice");
				proc.ended = true;
			},
			kill: () => {
				proc.kills += 1;
				proc.exit(143);
			},
			stdout,
			stderr,
			exited,
			exit: (code) => {
				try {
					out?.close();
					err?.close();
				} catch {
					// already closed
				}
				resolveExit(code);
			},
			stdoutWrite: (text) => out?.enqueue(new TextEncoder().encode(text)),
		};
		procs.push(proc);
		return proc;
	};
	return { spawn, procs };
}

function fakeStat(): RelayStat {
	return {
		t: "stat",
		enforced: true,
		host: { totalMemGb: 64, perfCores: 8, effCores: 4 },
		budget: { memMb: 40_000, cpu: 4.8, maxUnits: null },
		usage: { memMb: 0, units: 0, ios: { booted: 0 }, android: { booted: 0 } },
		pressure: "normal",
		blocked: { ios: null, android: null },
		queue: { depth: 0, byReason: {} },
		measured: { memUsedPct: 40, cpuUsedPct: 10 },
		activeOwners: 0,
	};
}

type Harness = ReturnType<typeof fakeSocket> & {
	clock: ReturnType<typeof fakeClock>;
	stub: ReturnType<typeof spawnStub>;
	done: Promise<UplinkEnd>;
	policies: RelayPolicy[];
	statsSent: number;
	options: UplinkOptions;
};

function harness(over: Partial<UplinkOptions> & { throwOn?: (argv: readonly string[]) => boolean } = {}): Harness {
	const sock = fakeSocket();
	const clock = fakeClock();
	const stub = spawnStub({ ...(over.throwOn ? { throwOn: over.throwOn } : {}) });
	const policies: RelayPolicy[] = [];
	const h = { ...sock, clock, stub, policies, statsSent: 0 } as Harness;
	const options: UplinkOptions = {
		relayUrl: "wss://relay.test",
		hostToken: "whc_secret",
		organizationId: ORG,
		env: { PATH: "/bin", WARDEN_CAPACITY: "off" },
		self: ["/w"],
		hello: { version: "1.2.3", os: "darwin", arch: "arm64" },
		spawn: stub.spawn,
		connect: () => sock.socket,
		stat: async () => ({ stat: fakeStat(), fresh: true }),
		onStatSent: () => {
			h.statsSent += 1;
		},
		onPolicy: (p) => policies.push(p),
		schedule: clock.schedule,
		random: () => 0.5,
		...over,
	};
	h.options = options;
	h.done = serveUplink(options);
	return h;
}

const open = (h: Harness, ch: number, cmd: string[] = ["ls", "--json"], owner: object | undefined = alice) =>
	h.control({ t: "open", ch, cmd, ...(owner ? { owner } : {}) });

describe("uplinkUrl", () => {
	test("the enrollment's relay base + /v1/hosts/uplink", () => {
		expect(uplinkUrl("wss://relay.example")).toBe("wss://relay.example/v1/hosts/uplink");
		expect(uplinkUrl("ws://127.0.0.1:9000")).toBe("ws://127.0.0.1:9000/v1/hosts/uplink");
	});
});

describe("hello", () => {
	test("the first frame after the socket opens, decodable by the codec", async () => {
		const h = harness();
		h.open();
		await flush();
		const first = h.sent[0];
		expect(typeof first).toBe("string");
		expect(decodeControl(first as string)).toEqual({
			t: "hello",
			proto: RELAY_PROTO,
			version: "1.2.3",
			os: "darwin",
			arch: "arm64",
			caps: [...HOST_CAPS, CHECK_CAP],
		});
	});

	test("a relay hello with proto 1 ends the run, not a reconnect", async () => {
		const h = harness();
		h.open();
		h.control({ t: "hello", proto: 1, version: "0", os: "linux", arch: "x64", caps: [] });
		expect(await h.done).toEqual({ kind: "old-relay", proto: 1 });
		expect(h.closedBy()?.code).toBe(1000);
	});

	test("a relay hello with proto 2 is fine", async () => {
		const h = harness();
		h.open();
		h.control({ t: "hello", proto: 2, version: "0", os: "linux", arch: "x64", caps: [] });
		await flush();
		expect(h.closedBy()).toBeUndefined();
	});
});

describe("stat loop", () => {
	test("right after hello, then again at the jittered interval; stops on close", async () => {
		const h = harness();
		h.open();
		await flush();
		expect(h.controls().map((c) => c?.t)).toEqual(["hello", "stat"]);
		expect(h.statsSent).toBe(1);
		expect(h.clock.pending().map((t) => t.ms)).toEqual([15_000]);
		await h.clock.fireNext();
		expect(h.controls().filter((c) => c?.t === "stat")).toHaveLength(2);
		h.relayClose(1006);
		await h.done;
		expect(h.clock.pending()).toHaveLength(0);
	});

	test("the interval is jittered by the injected random", async () => {
		const h = harness({ random: () => 0 });
		h.open();
		await flush();
		expect(h.clock.pending().map((t) => t.ms)).toEqual([12_000]);
	});

	test("a throwing stat build skips that beat; the loop and the socket go on", async () => {
		let n = 0;
		const h = harness({
			stat: async () => {
				n += 1;
				if (n === 1) throw new Error("boom");
				return { stat: fakeStat(), fresh: true };
			},
		});
		h.open();
		await flush();
		expect(h.controls().filter((c) => c?.t === "stat")).toHaveLength(0);
		expect(h.closedBy()).toBeUndefined();
		await h.clock.fireNext();
		expect(h.controls().filter((c) => c?.t === "stat")).toHaveLength(1);
	});
});

describe("check-now", () => {
	const types = (h: Harness) => h.controls().map((c) => c?.t);

	test("a fresh stat, then checked with the same id; the beat keeps its own time", async () => {
		const h = harness();
		h.open();
		await flush();
		h.control({ t: "check-now", id: 7 });
		await flush();
		expect(types(h)).toEqual(["hello", "stat", "stat", "checked"]);
		expect(h.controls().at(-1)).toEqual({ t: "checked", id: 7, fresh: true });
		expect(h.clock.pending().map((t) => t.ms)).toEqual([15_000]);
	});

	test("one that arrives while another runs shares its measurement and is still answered", async () => {
		const reading = Promise.withResolvers<StatReading>();
		let reads = 0;
		const h = harness({
			stat: async () => {
				reads += 1;
				return reads === 1 ? { stat: fakeStat(), fresh: true } : reading.promise;
			},
		});
		h.open();
		await flush();
		h.control({ t: "check-now", id: 1 });
		h.control({ t: "check-now", id: 2 });
		await flush();
		expect(types(h)).not.toContain("checked");
		reading.resolve({ stat: fakeStat(), fresh: true });
		await flush();
		expect(reads).toBe(2);
		expect(h.controls().slice(-2)).toEqual([
			{ t: "checked", id: 1, fresh: true },
			{ t: "checked", id: 2, fresh: true },
		]);
	});

	test("answered even when the figures cannot be read", async () => {
		const h = harness({
			stat: async () => {
				throw new Error("boom");
			},
		});
		h.open();
		await flush();
		h.control({ t: "check-now", id: 4 });
		await flush();
		expect(types(h)).toEqual(["hello", "checked"]);
		expect(h.controls().at(-1)).toEqual({ t: "checked", id: 4, fresh: false });
	});

	test("the last figures sent again are not called fresh", async () => {
		const h = harness({ stat: async () => ({ stat: fakeStat(), fresh: false }) });
		h.open();
		await flush();
		h.control({ t: "check-now", id: 5 });
		await flush();
		expect(types(h)).toEqual(["hello", "stat", "stat", "checked"]);
		expect(h.controls().at(-1)).toEqual({ t: "checked", id: 5, fresh: false });
	});
});

describe("policy", () => {
	const policy: RelayPolicy = { t: "policy", maxDevices: 2, maxMemPct: 80, maxCpuPct: null, exclusive: false };
	test("a valid policy is handed on; a newer one replaces it; an invalid one is ignored", async () => {
		const h = harness();
		h.open();
		h.control(policy);
		h.control({ ...policy, maxDevices: 3 });
		h.control({ ...policy, maxMemPct: 120 });
		h.control({ t: "policy", maxDevices: 1 });
		await flush();
		expect(h.policies.map((p) => p.maxDevices)).toEqual([2, 3]);
	});
});

describe("open", () => {
	test("spawns __host-serve with the owner (org kept) and the relay channel env laid over last", async () => {
		const h = harness({ env: { PATH: "/bin", WARDEN_CAPACITY: "on", WARDEN_HOST_TOKEN: "x" } });
		h.open();
		open(h, 1);
		await flush();
		const [proc] = h.stub.procs;
		expect(proc?.argv).toEqual(["/w", "__host-serve", "--relay-owner", JSON.stringify(alice)]);
		expect(proc?.env.WARDEN_CAPACITY).toBe("off");
		expect(proc?.env.SSH_ORIGINAL_COMMAND).toBe("ls --json");
		expect(proc?.env[HOST_OWNER_ENV]).toBeUndefined();
	});

	test("no org, or another org: stderr reason + exit 2 on that channel, nothing spawned", async () => {
		const h = harness();
		h.open();
		open(h, 1, ["ls"], { machineId: "m", user: "u" });
		open(h, 2, ["ls"], { machineId: "m", user: "u", org: "org-2" });
		await flush();
		expect(h.stub.procs).toHaveLength(0);
		expect(h.controls().filter((c) => c?.t === "exit")).toEqual([
			{ t: "exit", ch: 1, code: 2 },
			{ t: "exit", ch: 2, code: 2 },
		]);
		expect(h.stderrOn(1)).toContain("organization");
		expect(h.stderrOn(2)).not.toContain("org-1");
	});

	test("a throwing spawn: exit 255 for that channel, the others still served", async () => {
		const h = harness({ throwOn: (argv) => argv.at(-1)?.includes("u-bad") === true });
		h.open();
		open(h, 1, ["ls"], { ...alice, user: "u-bad" });
		open(h, 2);
		await flush();
		expect(h.controls()).toContainEqual({ t: "exit", ch: 1, code: 255 });
		expect(h.stub.procs).toHaveLength(1);
		h.stub.procs[0]?.stdoutWrite("hi");
		h.stub.procs[0]?.exit(0);
		await flush();
		expect(h.controls()).toContainEqual({ t: "exit", ch: 2, code: 0 });
		expect(h.closedBy()).toBeUndefined();
	});

	test("output larger than a relay frame is split, every byte in order", async () => {
		const h = harness();
		h.open();
		open(h, 1);
		await flush();
		const text = Array.from({ length: 300_000 }, (_, i) => `${i}\n`).join("") + "x".repeat(RELAY_LIMITS.maxFrameBytes);
		h.stub.procs[0]?.stdoutWrite(text);
		h.stub.procs[0]?.exit(0);
		// each MiB after the first takes a timer turn
		for (let i = 0; i < 50 && !h.controls().some((c) => c?.t === "exit"); i++) await Bun.sleep(2);
		const frames = h.sent.filter((f): f is Uint8Array => typeof f !== "string");
		expect(frames.length).toBeGreaterThan(1);
		expect(Math.max(...frames.map((f) => f.byteLength))).toBe(SEND_MAX_BYTES);
		expect(Buffer.concat(frames.map((f) => decodeData(f)?.payload ?? new Uint8Array())).toString()).toBe(text);
	});

	test("an open on a live channel id is dropped; the running process is untouched", async () => {
		const h = harness();
		h.open();
		open(h, 1);
		open(h, 1, ["claim", "ios"]);
		await flush();
		expect(h.stub.procs).toHaveLength(1);
		expect(h.stub.procs[0]?.kills).toBe(0);
		expect(h.controls().filter((c) => c?.t === "exit")).toEqual([]);
	});

	test("a command refused before it runs is reported with who asked and why; one that runs is not", () => {
		const refused: unknown[][] = [];
		const h = harness({ onRefused: (...args) => refused.push(args) });
		h.open();
		open(h, 1);
		open(h, 2, ["x".repeat(RELAY_LIMITS.maxCmdBytes + 1)]);
		expect(refused).toEqual([[alice, [expect.any(String)], expect.stringContaining("too long")]]);
	});

	test("command caps: more than 64 words, or more than 16 KiB, refused", async () => {
		const h = harness();
		h.open();
		open(
			h,
			1,
			Array.from({ length: RELAY_LIMITS.maxCmdWords + 1 }, () => "w")
		);
		open(h, 2, ["x".repeat(RELAY_LIMITS.maxCmdBytes + 1)]);
		open(h, 3, ["é".repeat(RELAY_LIMITS.maxCmdBytes / 2)]);
		open(
			h,
			4,
			Array.from({ length: RELAY_LIMITS.maxCmdWords }, () => "w")
		);
		await flush();
		expect(h.controls().filter((c) => c?.t === "exit")).toEqual([
			{ t: "exit", ch: 1, code: 2 },
			{ t: "exit", ch: 2, code: 2 },
		]);
		expect(h.stub.procs).toHaveLength(2);
		expect(h.stderrOn(1)).toContain("too long");
	});

	test("the 33rd concurrent channel on the host is refused", async () => {
		const h = harness();
		h.open();
		for (let i = 0; i < RELAY_LIMITS.maxChannelsPerHost; i++) {
			open(h, i + 1, ["ls"], { machineId: "m", user: `user-${i % 8}-${Math.floor(i / 8)}`, org: ORG });
		}
		open(h, 100, ["ls"], { machineId: "m", user: "fresh", org: ORG });
		await flush();
		expect(h.stub.procs).toHaveLength(RELAY_LIMITS.maxChannelsPerHost);
		expect(h.controls()).toContainEqual({ t: "exit", ch: 100, code: 2 });
	});

	test("the 9th concurrent channel for one user is refused; another user is still served", async () => {
		const h = harness();
		h.open();
		for (let i = 0; i < RELAY_LIMITS.maxChannelsPerUser; i++) {
			open(h, i + 1, ["ls"], { ...alice, machineId: `laptop-${i % 2}` });
		}
		open(h, 9);
		open(h, 10, ["ls"], { ...alice, user: "u-b" });
		await flush();
		expect(h.controls()).toContainEqual({ t: "exit", ch: 9, code: 2 });
		expect(h.stub.procs).toHaveLength(RELAY_LIMITS.maxChannelsPerUser + 1);
		expect(h.stderrOn(9)).not.toContain("u-a");
	});

	test("a finished channel frees its slot", async () => {
		const h = harness();
		h.open();
		for (let i = 0; i < RELAY_LIMITS.maxChannelsPerUser; i++) open(h, i + 1);
		await flush();
		h.stub.procs[0]?.exit(0);
		await flush();
		open(h, 50);
		await flush();
		expect(h.stub.procs).toHaveLength(RELAY_LIMITS.maxChannelsPerUser + 1);
	});
});

describe("channel lifetime", () => {
	test("stdin reaches the channel; writes after eof are dropped, not thrown", async () => {
		const h = harness();
		h.open();
		open(h, 1);
		await flush();
		h.data(1, "in");
		h.control({ t: "eof", ch: 1 });
		h.control({ t: "eof", ch: 1 });
		expect(() => h.data(1, "late")).not.toThrow();
		const proc = h.stub.procs[0];
		expect(proc?.writes).toEqual(["in"]);
		expect(proc?.ended).toBe(true);
	});

	test("writes after the channel exited are dropped", async () => {
		const h = harness();
		h.open();
		open(h, 1);
		await flush();
		h.stub.procs[0]?.exit(0);
		await flush();
		expect(() => h.data(1, "late")).not.toThrow();
		expect(h.stub.procs[0]?.writes).toEqual([]);
	});

	test("the relay closing one channel kills its process group; the others carry on", async () => {
		const h = harness();
		h.open();
		open(h, 1);
		open(h, 2);
		await flush();
		h.control({ t: "exit", ch: 1, code: 0 });
		await flush();
		expect(h.stub.procs[0]?.kills).toBeGreaterThan(0);
		expect(h.stub.procs[1]?.kills).toBe(0);
		expect(h.closedBy()).toBeUndefined();
	});

	test("the leader exiting also kills its group (a grandchild holding stdout cannot keep the channel)", async () => {
		const h = harness();
		h.open();
		open(h, 1);
		await flush();
		h.stub.procs[0]?.exit(0);
		await flush();
		expect(h.stub.procs[0]?.kills).toBeGreaterThan(0);
	});

	test("a process holding the channel's output after the leader exited cannot keep the channel: exit after the grace", async () => {
		const never = () => new ReadableStream<Uint8Array>({ start: () => undefined });
		let resolveExit: (code: number) => void = () => undefined;
		const spawn: ChannelSpawn = () => ({
			write: () => undefined,
			end: () => undefined,
			kill: () => undefined,
			stdout: never(),
			stderr: never(),
			exited: new Promise<number>((r) => {
				resolveExit = r;
			}),
		});
		const h = harness({ spawn, drainGraceMs: 10 });
		h.open();
		open(h, 1);
		await flush();
		resolveExit(0);
		await Bun.sleep(30);
		await flush();
		expect(h.controls()).toContainEqual({ t: "exit", ch: 1, code: 0 });
		open(h, 1);
		await flush();
		expect(h.controls().filter((c) => c?.t === "exit")).toHaveLength(1);
	});

	test("socket close kills every channel's group", async () => {
		const h = harness();
		h.open();
		open(h, 1);
		open(h, 2);
		await flush();
		h.relayClose(1006);
		expect(await h.done).toEqual({ kind: "closed", code: 1006 });
		expect(h.stub.procs.map((p) => p.kills > 0)).toEqual([true, true]);
	});

	test("the bearer is the host credential, never in the url", async () => {
		const seen: { url: string; headers: Record<string, string> }[] = [];
		const sock = fakeSocket();
		const h = harness({
			connect: (url, headers) => {
				seen.push({ url, headers });
				return sock.socket;
			},
		});
		void h;
		expect(seen[0]?.url).toBe("wss://relay.test/v1/hosts/uplink");
		expect(seen[0]?.headers).toEqual({ Authorization: "Bearer whc_secret" });
	});
});

describe("channelCommand", () => {
	test("the relay env wins over the uplink's own WARDEN_CAPACITY", () => {
		const run = channelCommand(["/w"], { WARDEN_CAPACITY: "1" }, alice, ["claim", "ios"]);
		expect(run.env.WARDEN_CAPACITY).toBe("off");
		expect(run.argv.at(-1)).toBe(JSON.stringify(alice));
	});
});

describe("bunChannel (real processes)", () => {
	test("kill takes the whole process group, so a child of the channel cannot outlive it", async () => {
		const proc = bunChannel(["sh", "-c", "sleep 30 & echo $!; wait"], { PATH: process.env.PATH });
		const reader = proc.stdout.getReader();
		const { value } = await reader.read();
		const child = Number(new TextDecoder().decode(value).trim());
		expect(child).toBeGreaterThan(0);
		proc.kill();
		await proc.exited;
		let alive = true;
		for (let i = 0; i < 50 && alive; i++) {
			try {
				process.kill(child, 0);
				await Bun.sleep(20);
			} catch {
				alive = false;
			}
		}
		expect(alive).toBe(false);
	});

	test("write after end does not throw", async () => {
		const proc = bunChannel(["cat"], { PATH: process.env.PATH });
		proc.end();
		expect(() => proc.write(new TextEncoder().encode("x"))).not.toThrow();
		proc.kill();
		await proc.exited;
	});
});

describe("runUplink", () => {
	const finals = Object.values(RELAY_CLOSE);
	for (const code of finals) {
		test(`close ${code} ends the run with its message`, async () => {
			const sock = fakeSocket();
			const slept: number[] = [];
			const run = runUplink({
				...harness().options,
				connect: () => sock.socket,
				sleep: async (ms) => void slept.push(ms),
			});
			sock.open();
			sock.relayClose(code);
			const outcome = await run;
			expect(outcome.kind).toBe("final");
			if (outcome.kind === "final") expect(outcome.code).toBe(code);
			expect(slept).toEqual([]);
		});
	}

	test("messages name the fix and never delete the credential", async () => {
		const { FINAL_CLOSE_MESSAGES } = await import("./uplink");
		// enroll refuses while the old enrollment is here, so both say unenroll first
		for (const code of [RELAY_CLOSE.tokenRefused, RELAY_CLOSE.tokenRevoked]) {
			expect(FINAL_CLOSE_MESSAGES[code]).toContain("warden host unenroll, then warden host enroll");
		}
		expect(FINAL_CLOSE_MESSAGES[RELAY_CLOSE.replaced]).toContain("another");
		expect(FINAL_CLOSE_MESSAGES[RELAY_CLOSE.sessionEnded]).toContain("session");
	});

	test("any other code reconnects with capped, jittered backoff", async () => {
		const sockets: ReturnType<typeof fakeSocket>[] = [];
		const slept: number[] = [];
		const stop = new AbortController();
		const run = runUplink({
			...harness().options,
			connect: () => {
				const s = fakeSocket();
				sockets.push(s);
				queueMicrotask(() => {
					s.open();
					if (sockets.length < 8) s.relayClose(1006);
					else s.relayClose(RELAY_CLOSE.replaced);
				});
				return s.socket;
			},
			random: () => 1,
			sleep: async (ms) => void slept.push(ms),
			signal: stop.signal,
		});
		const outcome = await run;
		expect(outcome.kind).toBe("final");
		expect(sockets).toHaveLength(8);
		expect(slept).toHaveLength(7);
		expect(Math.max(...slept)).toBeLessThanOrEqual(30_000);
		expect(slept[1]).toBeGreaterThan(slept[0] ?? 0);
	});

	test("a stop during the wait to redial ends the run at once", async () => {
		const sock = fakeSocket();
		const stop = new AbortController();
		const waiting = Promise.withResolvers<void>();
		const run = runUplink({
			...harness().options,
			connect: () => sock.socket,
			sleep: () => {
				waiting.resolve();
				return new Promise<void>(() => undefined);
			},
			signal: stop.signal,
		});
		sock.relayClose(1006);
		await waiting.promise;
		stop.abort();
		expect(await run).toEqual({ kind: "stopped" });
	});

	test("a stop does not wait for a relay that never answers the close; frames after it are ignored", async () => {
		const sock = fakeSocket();
		const stop = new AbortController();
		const h = harness({ signal: stop.signal, connect: () => ({ ...sock.socket, close: () => undefined }) });
		sock.open();
		await flush();
		stop.abort();
		const grace = h.clock.pending().at(-1);
		expect(grace?.ms).toBe(2_000);
		grace?.fn();
		expect(await h.done).toEqual({ kind: "closed", code: 1000 });
		sock.control({ t: "open", ch: 5, cmd: ["ls"], owner: alice });
		expect(h.stub.procs).toHaveLength(0);
	});

	test("a relay that answers the close leaves no timer behind", async () => {
		const stop = new AbortController();
		const h = harness({ signal: stop.signal });
		h.open();
		await flush();
		stop.abort();
		await h.done;
		expect(h.clock.pending()).toEqual([]);
	});

	test("proto 1 relay ends the run", async () => {
		const sock = fakeSocket();
		const run = runUplink({ ...harness().options, connect: () => sock.socket, sleep: async () => undefined });
		sock.open();
		sock.control({ t: "hello", proto: 1, version: "0", os: "x", arch: "y", caps: [] });
		expect((await run).kind).toBe("old-relay");
	});
});

test("encodeControl round trip of what the uplink sends (sanity)", () => {
	expect(decodeControl(encodeControl({ t: "exit", ch: 3, code: 2 }))).toEqual({ t: "exit", ch: 3, code: 2 });
});

describe("output and the relay's flow control", () => {
	/** long enough for a waiting pump to poll a few times */
	const settle = () => Bun.sleep(40);
	const flow = (h: Harness, ch: number, send: boolean) => h.control({ t: "flow", ch, send });

	async function twoChannels(over: Partial<UplinkOptions> = {}) {
		const h = harness(over);
		h.open();
		open(h, 1);
		open(h, 2);
		await flush();
		const [first, second] = h.stub.procs;
		if (!first || !second) throw new Error("no channels");
		return { h, first, second };
	}

	test("a held channel sends nothing until released; the others are not held", async () => {
		const { h, first, second } = await twoChannels();
		flow(h, 1, false);
		first.stdoutWrite("held");
		second.stdoutWrite("free");
		await settle();
		expect([h.stdoutOn(1), h.stdoutOn(2)]).toEqual(["", "free"]);
		flow(h, 1, true);
		await settle();
		expect(h.stdoutOn(1)).toBe("held");
		h.relayClose(1000);
	});

	test("it waits while the uplink's own socket has a full write unsent", async () => {
		const { h, first } = await twoChannels();
		h.unsent.bytes = SEND_MAX_BYTES;
		first.stdoutWrite("later");
		await settle();
		expect(h.stdoutOn(1)).toBe("");
		h.unsent.bytes = 0;
		await settle();
		expect(h.stdoutOn(1)).toBe("later");
		h.relayClose(1000);
	});

	test("a command that ended while held keeps its output past the drain grace, and exits after it", async () => {
		const { h, first } = await twoChannels({ drainGraceMs: 10 });
		flow(h, 1, false);
		first.stdoutWrite("one");
		first.stdoutWrite("two");
		first.exit(0);
		await Bun.sleep(100);
		expect(h.controls().filter((c) => c?.t === "exit")).toEqual([]);
		flow(h, 1, true);
		await settle();
		expect(h.stdoutOn(1)).toBe("onetwo");
		expect(h.sent.at(-1)).toBe(JSON.stringify({ t: "exit", ch: 1, code: 0 }));
		h.relayClose(1000);
	});

	// no frame is left to release, so no `send: true` can ever find the channel
	test("told to wait after its last output, a command that exited leaves no timer running", async () => {
		let polled = 0;
		const poll = (ms: number) => {
			polled++;
			return Bun.sleep(Math.min(ms, 1));
		};
		const { h, first } = await twoChannels({ drainGraceMs: 10, poll });
		flow(h, 1, false);
		first.exit(0);
		await settle();
		expect(h.controls()).toContainEqual({ t: "exit", ch: 1, code: 0 });
		const after = polled;
		await settle();
		expect(polled).toBe(after);
		h.relayClose(1000);
	});

	test("the relay ending a held channel ends the wait and frees the channel", async () => {
		const { h, first } = await twoChannels({ drainGraceMs: 10 });
		flow(h, 1, false);
		first.stdoutWrite("never");
		await settle();
		h.control({ t: "exit", ch: 1, code: 255 });
		await settle();
		expect(h.stdoutOn(1)).toBe("");
		open(h, 1);
		await flush();
		expect(h.stub.procs).toHaveLength(3);
		h.relayClose(1000);
	});
});

describe("a runner that builds goldens", () => {
	test("lists the cap, hands on what the relay asks, and sends its state while connected", async () => {
		const calls: string[] = [];
		let send: ((frame: RelayControl) => void) | undefined;
		const h = harness({
			goldens: {
				connected: (link) => {
					send = link;
				},
				disconnected: () => calls.push("disconnected"),
				list: () => calls.push("list"),
				build: (profile) => calls.push(`build ${profile}`),
			},
		});
		h.open();
		await flush();
		const hello = h.controls()[0];
		expect(hello?.t === "hello" && hello.caps).toContain(GOLDEN_CAP);
		h.control({ t: "golden-list" });
		h.control({ t: "golden-build", profile: "iphone-17" });
		h.control({ t: "golden-build", profile: "../x" });
		send?.({ t: "golden-state", goldens: [], models: [] });
		expect(h.controls().at(-1)).toEqual({ t: "golden-state", goldens: [], models: [] });
		h.relayClose(1006);
		await h.done;
		expect(calls).toEqual(["list", "build iphone-17", "disconnected"]);
	});

	test("one that cannot does not say it can, and ignores the frames", async () => {
		const h = harness();
		h.open();
		await flush();
		const hello = h.controls()[0];
		expect(hello?.t === "hello" && hello.caps).not.toContain(GOLDEN_CAP);
		h.control({ t: "golden-list" });
		await flush();
		expect(h.controls().map((c) => c?.t)).toEqual(["hello", "stat"]);
	});
});

describe("a runner that updates itself", () => {
	function fakeUpdater() {
		const calls: string[] = [];
		const state = { link: undefined as UpdateLink | undefined, installing: false };
		const updater: AutoUpdater = {
			start: async () => false,
			connected: (link) => {
				state.link = link;
			},
			disconnected: () => calls.push("disconnected"),
			proven: () => calls.push("proven"),
			refused: async () => false,
			policy: (policy) => calls.push(`policy ${policy.autoUpdate}`),
			updateNow: () => calls.push("now"),
			claimed: () => calls.push("claimed"),
			installing: () => state.installing,
			draining: () => state.installing,
			settled: async () => {},
			stop: () => calls.push("stop"),
		};
		return { updater, calls, state };
	}

	test("lists the cap, hands the updater what the relay says, and sends its state", async () => {
		const { updater, calls, state } = fakeUpdater();
		const h = harness({ updater });
		h.open();
		await flush();
		const hello = h.controls()[0];
		expect(hello?.t === "hello" && hello.caps).toContain(UPDATE_CAP);
		h.control({ t: "hello", proto: 2, version: "0", os: "linux", arch: "x64", caps: [] });
		const limits = { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false };
		h.control({ t: "policy", ...limits, autoUpdate: true });
		h.control({ t: "update-now" });
		state.link?.send({ t: "update-state", state: "current", latest: null, reason: null });
		expect(h.controls().at(-1)).toEqual({ t: "update-state", state: "current", latest: null, reason: null });
		h.relayClose(1006);
		await h.done;
		expect(calls).toEqual(["proven", "policy true", "now", "disconnected"]);
	});

	test("counts claims apart from other commands, and tells the updater of a claim", async () => {
		const { updater, calls, state } = fakeUpdater();
		const h = harness({ updater });
		h.open();
		await flush();
		open(h, 1, ["claim", "ios"]);
		open(h, 2, ["ls", "--json"]);
		expect(state.link?.commands()).toEqual({ claims: 1, others: 1 });
		expect(calls).toEqual(["claimed"]);
		h.relayClose(1006);
		await h.done;
		expect(state.link?.commands()).toEqual({ claims: 0, others: 0 });
	});

	test("starts nothing while warden is being replaced", async () => {
		const { updater, state } = fakeUpdater();
		const h = harness({ updater });
		h.open();
		await flush();
		state.installing = true;
		open(h, 1);
		await flush();
		expect(h.stderrOn(1)).toContain("this runner is updating warden, try again in a minute");
		expect(h.controls().at(-1)).toEqual({ t: "exit", ch: 1, code: 2 });
	});
});
