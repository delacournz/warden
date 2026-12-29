import { afterEach, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { type FakeRelay, startFakeRelay } from "./relay.testing";
import { dialRelay, dialUrl } from "./relay-dial";
import {
	DIRECT_CAP,
	decodeControl,
	encodeControl,
	encodeData,
	RELAY_PROTO,
	type RelayControl,
	STREAM,
} from "./relay-protocol";
import { serveUplink } from "./uplink";

const MIB = 1024 * 1024;
const UPLINK = `${import.meta.dir}/uplink.ts`;
const DIALER = `${import.meta.dir}/relay-dial.ts`;

/**
 * Stopped uploads are reported this long after the first attempt started: before bun's own timeout, which kills the
 * processes to ask.
 */
const STOPPED_AFTER_MS = 45_000;

/**
 * `dialRelay` in a process of its own, as each upload has: it reads the relay on its own event loop. SIGUSR2 makes it
 * say how far it got.
 */
const UPLOADER = `
const [url, module, mib] = process.argv.slice(1);
let sent = 0;
let ws;
let flow = "none";
process.on("SIGUSR2", () => {
	console.error("read " + sent + " MiB, " + (ws?.bufferedAmount ?? 0) + " bytes unsent, last flow " + flow);
});
const connect = (to, headers) => {
	ws = new WebSocket(to, { headers });
	ws.addEventListener("message", (e) => { if (String(e.data).includes('"flow"')) flow = e.data; });
	ws.addEventListener("close", (e) => {
		if (e.code > 1001) console.error("socket closed " + e.code + " " + e.reason + ", last flow " + flow);
	});
	return ws;
};
const { dialRelay } = await import(module);
const chunk = new Uint8Array(1024 * 1024).fill(7);
const stdin = new ReadableStream({ pull: (c) => { if (sent++ === Number(mib)) c.close(); else c.enqueue(chunk); } });
const err = (c) => process.stderr.write(c);
process.exit(await dialRelay({ url, token: "user-token", machine: "m-laptop", cmd: ["warden", "__host-recv", mib], stdin, out: () => {}, err, connect }));
`;

/**
 * The real uplink in its own process (the relay's event loop must keep sending while the runner lags), each channel
 * slow to take what it is sent. A channel exits 0 only when as many MiB came through as its command's last word says.
 * It is slow by the MiB, not by the frame, else eight uploads outlast their test on a CI Mac. Smaller uploads are no way
 * to save time: they miss a sender that reads a request to wait too late.
 * SIGUSR2 makes it say what each channel received, and it says why its socket closed.
 */
const SLOW_UPLINK = `
const [relayUrl, module] = process.argv.slice(1);
const channels = [];
process.on("SIGUSR2", () => {
	console.error("received " + (channels.map((c) => c.received + "/" + c.expected).join(", ") || "nothing"));
});
// the uplink's own socket passes on the close code only
globalThis.WebSocket = class extends WebSocket {
	constructor(...args) {
		super(...args);
		this.addEventListener("close", (e) => console.error("socket closed " + e.code + " " + e.reason));
	}
};
const { serveUplink } = await import(module);
const empty = () => new ReadableStream({ start: (c) => c.close() });
const end = await serveUplink({
	relayUrl,
	hostToken: "host-token",
	organizationId: "org-1",
	hello: { version: "0.0.0-test", os: "darwin", arch: "arm64" },
	env: {},
	spawn: (_argv, env) => {
		const expected = Number(env.SSH_ORIGINAL_COMMAND.split(" ").at(-1).replaceAll("'", "")) * 1024 * 1024;
		const channel = { received: 0, expected };
		channels.push(channel);
		let finish;
		const exited = new Promise((resolve) => { finish = resolve; });
		return {
			write: (c) => {
				const before = Math.floor(channel.received / 1048576);
				channel.received += c.byteLength;
				if (Math.floor(channel.received / 1048576) > before) Bun.sleepSync(5);
			},
			end: () => finish(channel.received === expected ? 0 : 3),
			kill: () => finish(137),
			stdout: empty(),
			stderr: empty(),
			exited,
		};
	},
});
console.error("uplink ended " + JSON.stringify(end));
`;

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0).reverse()) c();
});

function relayOf(o: { bufferMaxBytes?: number; network?: "tailnet" } = {}): FakeRelay {
	const relay = startFakeRelay({ hostToken: "host-token", userToken: "user-token", ...o });
	cleanups.push(() => relay.stop());
	return relay;
}

async function until(done: () => boolean, tries = 200): Promise<void> {
	for (let i = 0; i < tries && !done(); i++) await Bun.sleep(10);
	if (!done()) throw new Error("timed out");
}

async function upload(relay: FakeRelay, chunks: number) {
	const url = dialUrl(relay.relayUrl, relay.hostId);
	if (!url.success) throw new Error(url.error);
	const chunk = new Uint8Array(MIB).fill(7);
	let sent = 0;
	const stdin = new ReadableStream<Uint8Array>({
		pull(c) {
			if (sent++ === chunks) c.close();
			else c.enqueue(chunk);
		},
	});
	const err: string[] = [];
	const code = await dialRelay({
		url: url.data,
		token: "user-token",
		machine: "m-laptop",
		cmd: ["warden", "__host-recv", String(chunks)],
		stdin,
		out: () => {},
		err: (c) => err.push(new TextDecoder().decode(c)),
	});
	return { code, err: err.join("") };
}

/** A process of a test's own, everything it wrote to stderr so far, and what it answers to SIGUSR2. */
function startProcess(script: string, args: string[], o: { echo?: boolean } = {}) {
	const child = Bun.spawn([process.execPath, "-e", script, ...args], { stdout: "ignore", stderr: "pipe" });
	cleanups.push(() => child.kill("SIGKILL"));
	let err = "";
	const read = (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of child.stderr) {
			err += decoder.decode(chunk, { stream: true });
			if (o.echo) process.stderr.write(chunk);
		}
	})();
	const report = async (): Promise<string> => {
		if (child.exitCode !== null) return `exited ${child.exitCode} ${err}`.trim();
		if (child.signalCode !== null) return `ended by ${child.signalCode} ${err}`.trim();
		const before = err.length;
		child.kill("SIGUSR2");
		for (let i = 0; i < 100 && err.length === before; i++) await Bun.sleep(10);
		return `running; ${err.slice(before).trim() || "gave no answer in 1 s"}`;
	};
	const ended = Promise.all([child.exited, read]).then(([code]) => ({ code, err }));
	return { ended, report };
}

function uploadElsewhere(relay: FakeRelay, mib: number) {
	const url = dialUrl(relay.relayUrl, relay.hostId);
	if (!url.success) throw new Error(url.error);
	return startProcess(UPLOADER, [url.data, DIALER, String(mib)]);
}

type Reports = { report: () => Promise<string> };

/**
 * `count` uploads at once, each of which must exit 0 before `stopped` resolves. Else it throws with where the relay,
 * the runner and the uploads stand.
 */
async function allWhole(relay: FakeRelay, runner: Reports, count: number, mib: number, stopped: Promise<unknown>) {
	const uploads = Array.from({ length: count }, () => uploadElsewhere(relay, mib));
	const results = await Promise.race([Promise.all(uploads.map((u) => u.ended)), stopped.then(() => undefined)]);
	if (results?.every((r) => r.code === 0 && r.err === "")) return;
	const relayed = relay.flowReport();
	const [ran, ...sent] = await Promise.all([runner, ...uploads].map((p) => p.report()));
	throw new Error(
		[
			results === undefined ? "the uploads stopped" : "an upload failed",
			`relay: ${relayed}`,
			`runner: ${ran}`,
			...sent.map((line, i) => `upload ${i + 1}: ${line}`),
		].join("\n")
	);
}

/** A socket upgraded by hand at `path`, which then never reads again. */
async function stalledSocket(relay: FakeRelay, path: string, token: string) {
	const { port, hostname } = new URL(relay.url);
	const socket = connect(Number(port), hostname);
	cleanups.push(() => socket.destroy());
	const head = [
		`GET ${path} HTTP/1.1`,
		`Host: ${hostname}:${port}`,
		"Upgrade: websocket",
		"Connection: Upgrade",
		"Sec-WebSocket-Version: 13",
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
		`Authorization: Bearer ${token}`,
		"",
		"",
	].join("\r\n");
	await new Promise<void>((resolve) => {
		socket.once("data", () => {
			socket.pause();
			resolve();
		});
		socket.write(head);
	});
	return socket;
}

/** What a runner far behind looks like to the relay. */
const stalledHost = (relay: FakeRelay) => stalledSocket(relay, "/v1/hosts/uplink", "host-token");

/** A caller far behind: it asks for a command and reads none of the output. */
async function stalledCaller(relay: FakeRelay): Promise<void> {
	const socket = await stalledSocket(relay, `/v1/hosts/${relay.hostId}/dial`, "user-token");
	const open = Buffer.from(JSON.stringify({ t: "open", cmd: ["warden", "ls"] }));
	// one masked text frame; an all-zero mask leaves the payload as it is
	socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | open.length, 0, 0, 0, 0]), open]));
}

async function slowRunner(relay: FakeRelay): Promise<Reports> {
	const uplink = startProcess(SLOW_UPLINK, [relay.relayUrl, UPLINK], { echo: true });
	await until(() => relay.hostFrames.some((f) => f.t === "hello"));
	return uplink;
}

/** A raw dialer: after `open` it sends `frames` of `bytes` payload at once and ignores every `flow` frame. */
function deafUpload(relay: FakeRelay, frames: number, bytes = MIB - 5) {
	const url = dialUrl(relay.relayUrl, relay.hostId);
	if (!url.success) throw new Error(url.error);
	const ws = new WebSocket(url.data, { headers: { Authorization: "Bearer user-token" } });
	cleanups.push(() => ws.close());
	const got: string[] = [];
	ws.onmessage = (e: MessageEvent) => got.push(String(e.data));
	ws.onopen = () => {
		ws.send(JSON.stringify({ t: "open", cmd: ["warden", "__host-recv"] }));
		const frame = encodeData(STREAM.stdin, 0, new Uint8Array(bytes));
		for (let i = 0; i < frames; i++) ws.send(frame);
	};
	return got;
}

const WIRE_ATTEMPTS = 3;

/**
 * `run` against a slow runner, again on a new relay when a socket's own framing broke. Seen while macOS was refusing
 * network buffers. A `send` that fails after it took part of its bytes breaks a Bun socket the same way: Bun sends
 * them again. Lost bytes, a wrong exit code or a stopped upload are never run again. Every attempt shares one `stopped`,
 * so a rerun that stalls still reports before bun's timeout.
 */
async function onSoundWire<T>(
	run: (relay: FakeRelay, runner: Reports, stopped: Promise<unknown>) => Promise<T>
): Promise<T> {
	let late = false;
	const stopped = Bun.sleep(STOPPED_AFTER_MS).then(() => {
		late = true;
	});
	for (let attempt = 1; ; attempt++) {
		const relay = relayOf();
		const runner = await slowRunner(relay);
		const again = () => !late && relay.brokenSockets.length > 0 && attempt < WIRE_ATTEMPTS;
		try {
			const result = await run(relay, runner, stopped);
			if (!again()) return result;
		} catch (e) {
			if (!again()) throw e;
		}
		console.warn(`attempt ${attempt}: ${relay.brokenSockets.join("; ")}`);
	}
}

const toldToWait = (got: string[]) => got.some((m) => decodeControl(m)?.t === "flow");
const ended = (got: string[]) => got.some((m) => decodeControl(m)?.t === "error");

describe("fake relay uploads", () => {
	test("an upload far bigger than the relay's buffer reaches a slow runner whole", async () => {
		// the channel's exit code says whether every byte arrived
		expect(await onSoundWire((relay) => upload(relay, 300))).toEqual({ code: 0, err: "" });
	}, 60_000);

	test("a bulk upload does not end the other channel of the same runner", async () => {
		const results = await onSoundWire(async (relay) => {
			const bulk = upload(relay, 200);
			await until(() => relay.dataFrames.length > 32);
			return [await upload(relay, 2), await bulk];
		});
		expect(results).toEqual([
			{ code: 0, err: "" },
			{ code: 0, err: "" },
		]);
	}, 60_000);

	test.each([2, 4, 8])(
		"%i bulk uploads to one runner at once all arrive whole",
		async (count) => {
			await onSoundWire((relay, runner, stopped) => allWhole(relay, runner, count, 100, stopped));
		},
		60_000
	);

	test("an upload that stops moving fails with where it stopped, on every side", async () => {
		const relay = relayOf();
		const socket = await stalledHost(relay);
		const runner = { report: async () => `socket paused: ${socket.isPaused()}` };
		// told to wait by a runner that never reads: it goes no further, and has half a second to read that
		const stopped = until(() => relay.flowReport().includes("waiting (told 1x)"), 2000).then(() => Bun.sleep(500));
		const stuck = allWhole(relay, runner, 1, 64, stopped);
		const report = await stuck.then(() => "arrived", String);
		expect(report).toContain("the uploads stopped");
		expect(report).toMatch(/relay: [1-9]\d* bytes queued for the runner/);
		expect(report).toMatch(/channel 1: [1-9]\d* bytes to the runner, 0 to the caller, waiting \(told 1x\), open/);
		expect(report).toContain("runner: socket paused: true");
		expect(report).toMatch(/upload 1: running; read \d+ MiB, \d+ bytes unsent, last flow \{"t":"flow","send":false\}/);
	}, 30_000);

	test("a runner whose socket closed says why", async () => {
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
			websocket: { open: (ws) => ws.close(1002, "a bad frame"), message: () => {} },
		});
		cleanups.push(() => server.stop(true));
		const runner = startProcess(SLOW_UPLINK, [`ws://127.0.0.1:${server.port}`, UPLINK]);
		await runner.ended;
		expect(await runner.report()).toContain("exited 0 socket closed 1002 a bad frame");
	}, 30_000);

	test("a process a signal ended is not reported as running", async () => {
		const child = startProcess('process.kill(process.pid, "SIGKILL"); await Bun.sleep(60_000);', []);
		await child.ended;
		expect(await child.report()).toBe("ended by SIGKILL");
	}, 30_000);

	test("a channel the relay ended says which limit it passed", async () => {
		const relay = relayOf();
		await stalledHost(relay);
		const bulk = deafUpload(relay, 64);
		await until(() => ended(bulk));
		expect(relay.flowReport()).toMatch(
			/channel 1: .* ended by the relay: \d+ bytes queued, \d+ sent since told to wait/
		);
	}, 30_000);

	test("a socket whose framing broke is told apart from one that closed or was cut off", async () => {
		const relay = relayOf();
		const cut = await stalledHost(relay);
		cut.destroy();
		deafUpload(relay, 0);
		const broken = await stalledSocket(relay, `/v1/hosts/${relay.hostId}/dial`, "user-token");
		expect(relay.brokenSockets).toEqual([]);
		// a text frame with a reserved bit set
		broken.write(Buffer.from([0xc1, 0x80, 0, 0, 0, 0]));
		await until(() => relay.brokenSockets.length > 0);
		expect(relay.brokenSockets).toEqual([expect.stringMatching(/^dial: 1006 Received /)]);
	}, 30_000);

	test("uploads end when their runner goes away, instead of waiting for it", async () => {
		const relay = relayOf();
		const host = await stalledHost(relay);
		const dial = upload(relay, 64);
		await until(() => relay.dataFrames.length > 4);
		host.destroy();
		const ended = await Promise.race([dial, Bun.sleep(5000).then(() => "still waiting")]);
		expect(ended).toMatchObject({ code: 255, err: expect.stringContaining("relay[offline]") });
	}, 30_000);

	test("every channel feeding a socket that is behind is told to wait, a new one at once", async () => {
		const relay = relayOf();
		await stalledHost(relay);
		const idle = deafUpload(relay, 0);
		await until(() => relay.dials.length === 1);
		deafUpload(relay, 12);
		await until(() => toldToWait(idle));
		const late = deafUpload(relay, 0);
		await until(() => toldToWait(late));
		expect([idle, late].map(ended)).toEqual([false, false]);
	}, 30_000);

	test("a small channel is never ended for the bytes of a bulk upload", async () => {
		const relay = relayOf();
		await stalledHost(relay);
		// ended itself, and its bytes stay queued: the runner's socket is over the limit from here on
		const bulk = deafUpload(relay, 64);
		await until(() => ended(bulk));
		const small = deafUpload(relay, 4, 1024);
		await until(() => toldToWait(small));
		await Bun.sleep(500);
		expect(ended(small)).toBe(false);
		expect(relay.dataFrames.filter((f) => f.bytes === 1029)).toHaveLength(4);
	}, 30_000);

	test("four times the limit is a hard cap: the next sender is ended, however little it sent", async () => {
		const relay = relayOf({ bufferMaxBytes: 4 * MIB });
		await stalledHost(relay);
		const senders: string[][] = [];
		// 3 MiB each, less than the limit: only the cap can end one
		for (let i = 0; i < 10; i++) {
			const before = relay.dataFrames.length;
			const got = deafUpload(relay, 3);
			senders.push(got);
			await until(() => ended(got) || relay.dataFrames.length === before + 3);
		}
		await until(() => senders.some(ended));
		expect(senders.slice(0, 4).map(ended)).toEqual([false, false, false, false]);
	}, 30_000);

	test("a dialer waits for a stalled runner instead of being ended", async () => {
		const relay = relayOf();
		await stalledHost(relay);
		const dial = upload(relay, 64);
		expect(await Promise.race([dial, Bun.sleep(1500).then(() => "waiting")])).toBe("waiting");
	}, 30_000);

	test("a runner's output waits for a stalled caller instead of being ended", async () => {
		const relay = relayOf();
		let produced = 0;
		let killed = false;
		const stdout = new ReadableStream<Uint8Array>({
			pull: (c) => {
				produced++;
				c.enqueue(new Uint8Array(MIB - 5));
			},
		});
		const stop = new AbortController();
		cleanups.push(() => stop.abort());
		void serveUplink({
			relayUrl: relay.relayUrl,
			hostToken: "host-token",
			organizationId: "org-1",
			hello: { version: "0.0.0-test", os: "darwin", arch: "arm64" },
			env: {},
			signal: stop.signal,
			spawn: () => ({
				write: () => {},
				end: () => {},
				kill: () => {
					killed = true;
				},
				stdout,
				stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
				exited: new Promise<number>(() => {}),
			}),
		});
		await until(() => relay.hostFrames.some((f) => f.t === "hello"));
		await stalledCaller(relay);
		await until(() => produced > 0);
		await Bun.sleep(500);
		const held = produced;
		await Bun.sleep(500);
		expect(produced).toBe(held);
		expect(held).toBeLessThan(32);
		expect(killed).toBe(false);
	}, 30_000);

	test("a dialer that ignores flow is told once, then fails with the reason, never with a hole", async () => {
		const relay = relayOf();
		await stalledHost(relay);
		const got = deafUpload(relay, 64);
		await until(() => got.some((m) => m.includes('"error"')));
		const frames = got.map((m) => decodeControl(m));
		expect(frames.filter((f) => f?.t === "flow")).toEqual([{ t: "flow", send: false }]);
		expect(got.join("")).toContain("a frame to the runner would have been dropped");
	}, 30_000);
});

describe("a Tailscale-only runner", () => {
	const ADDR = "100.101.102.103:47600";

	/** The runner's end of the uplink: what the relay told it, and a way to talk back. */
	async function tailnetRunner(caps: string[] = [DIRECT_CAP]) {
		const relay = relayOf({ network: "tailnet" });
		const told: RelayControl[] = [];
		const ws = new WebSocket(`${relay.relayUrl}/v1/hosts/uplink`, {
			headers: { authorization: "Bearer host-token" },
		} as unknown as string[]);
		cleanups.push(() => ws.close());
		ws.onmessage = (e) => {
			const frame = typeof e.data === "string" ? decodeControl(e.data) : undefined;
			if (frame !== undefined) told.push(frame);
		};
		await new Promise((opened) => {
			ws.onopen = opened;
		});
		const say = (frame: RelayControl) => ws.send(encodeControl(frame));
		say({ t: "hello", proto: RELAY_PROTO, version: "1.0.0", os: "darwin", arch: "arm64", caps });
		const next = async (t: RelayControl["t"]) => {
			for (let i = 0; i < 200; i++) {
				const at = told.findIndex((f) => f.t === t);
				if (at !== -1) return told.splice(at, 1)[0];
				await Bun.sleep(5);
			}
			throw new Error(`the relay never sent ${t}`);
		};
		const mint = (token = "user-token") =>
			fetch(`${relay.url}/v1/hosts/${relay.hostId}/direct-tickets`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "x-warden-machine": "m-laptop" },
			});
		return { relay, say, next, mint };
	}

	test("is told so once it says it can, and gets a ticket's holder as the owner", async () => {
		const { relay, say, next, mint } = await tailnetRunner();
		expect(await next("policy")).toMatchObject({ network: "tailnet" });
		expect((await mint()).status).toBe(409);
		say({ t: "direct-ready", addr: ADDR });
		await Bun.sleep(20);
		expect((await mint("nobody")).status).toBe(401);
		const { ticket, directUrl } = (await (await mint()).json()) as { ticket: string; directUrl: string };
		expect(directUrl).toBe(`ws://${ADDR}`);

		say({ t: "direct-check", id: 1, ticket, word: "claim" });
		expect(await next("direct-grant")).toMatchObject({ id: 1, owner: { machineId: "m-laptop", org: "org-1" } });
		say({ t: "direct-check", id: 2, ticket: `wdt_${"x".repeat(43)}`, word: "claim" });
		expect(await next("direct-deny")).toMatchObject({ id: 2, code: "HOST_AUTH" });
		expect(relay.directChecks).toEqual(["claim", "claim"]);
	});

	test("is never dialled through the relay", async () => {
		const { relay } = await tailnetRunner();
		let said = "";
		const code = await dialRelay({
			url: `${relay.relayUrl}/v1/hosts/${relay.hostId}/dial`,
			token: "user-token",
			machine: "m-laptop",
			cmd: ["warden", "ls"],
			stdin: new ReadableStream({ start: (c) => c.close() }),
			out: () => {},
			err: (c) => {
				said += typeof c === "string" ? c : new TextDecoder().decode(c);
			},
		});
		expect(code).not.toBe(0);
		expect(said).toContain("Tailscale");
		expect(relay.dataFrames).toEqual([]);
	});

	test("one too old for it is not told", async () => {
		const { relay, next } = await tailnetRunner([]);
		await expect(next("policy")).rejects.toThrow();
		expect(relay.hostFrames.map((f) => f.t)).toEqual(["hello"]);
	});
});
