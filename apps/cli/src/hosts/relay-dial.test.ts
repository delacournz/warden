import { describe, expect, test } from "bun:test";
import {
	dialRelay,
	dialUrl,
	parseRelayFailureLine,
	RELAY_FAILED,
	type RelayFailure,
	relayFailureCopy,
	relayFailureFromError,
	relayFailureLine,
	relayFailureOfFrame,
	relayKindOfCopy,
} from "./relay-dial";
import { SEND_MAX_BYTES } from "./relay-flow";
import { RELAY_LIMITS } from "./relay-protocol";

/** A WebSocket stand-in the test drives by hand: records what was sent, fires the handlers it is told to. */
class FakeSocket {
	static OPEN = 1;
	readyState = 0;
	binaryType = "blob";
	sent: string[] = [];
	binarySent = 0;
	binarySizes: number[] = [];
	bufferedAmount = 0;
	onopen: (() => void) | null = null;
	onmessage: ((e: { data: unknown }) => void) | null = null;
	onerror: (() => void) | null = null;
	onclose: ((e: { code: number }) => void) | null = null;
	send(data: string | Uint8Array) {
		if (typeof data === "string") this.sent.push(data);
		else {
			this.binarySent++;
			this.binarySizes.push(data.byteLength);
		}
	}
	close() {
		this.readyState = 3;
	}
	open() {
		this.readyState = 1;
		this.onopen?.();
	}
}

function dialWith(
	socket: FakeSocket | FakeSocket[],
	url = "wss://relay.test/v1/hosts/h1/dial",
	stdin?: ReadableStream<Uint8Array>,
	sleep?: (ms: number) => Promise<void>
) {
	const sockets = Array.isArray(socket) ? [...socket] : [socket];
	const err: string[] = [];
	const decoder = new TextDecoder();
	const connects: string[] = [];
	const done = dialRelay({
		url,
		token: "user-token",
		machine: "m1",
		cmd: ["version", "--json"],
		...(stdin !== undefined ? { stdin } : {}),
		out: () => {},
		err: (c) => err.push(decoder.decode(c)),
		restartRetryMs: 1,
		...(sleep !== undefined ? { sleep } : {}),
		connect: (u) => {
			connects.push(u);
			return sockets.shift() as unknown as WebSocket;
		},
	});
	return { done, err, connects };
}

describe("dialUrl", () => {
	test("built from the runner's relayUrl, never the API's", () => {
		expect(dialUrl("wss://relay.warden.test", "h1")).toEqual({
			success: true,
			data: "wss://relay.warden.test/v1/hosts/h1/dial",
		});
		expect(dialUrl("ws://127.0.0.1:4100", "a b")).toEqual({
			success: true,
			data: "ws://127.0.0.1:4100/v1/hosts/a%20b/dial",
		});
		expect(dialUrl("ws://localhost:4100/", "h1")).toEqual({
			success: true,
			data: "ws://localhost:4100/v1/hosts/h1/dial",
		});
	});

	test("http, ws to a non-local host, a path or credentials are refused, and the credentials never echoed", () => {
		for (const bad of [
			"https://relay.test",
			"http://127.0.0.1:4100",
			"ws://relay.test",
			"wss://relay.test/v1",
			"wss://relay.test?x=1",
			"wss://user:pw-s3cret@relay.test",
			"not a url",
		]) {
			const r = dialUrl(bad, "h1");
			expect(r.success).toBe(false);
			if (!r.success) {
				expect(r.error).toContain("relay address");
				expect(r.error).not.toContain("pw-s3cret");
			}
		}
	});
});

describe("relay failures", () => {
	test("the relay's error frames map to fixed copy (frames as the relay service sends them)", () => {
		const cases: Array<[{ code: string; message: string }, RelayFailure["kind"]]> = [
			[{ code: "HOST_AUTH", message: "your session is not valid; run `warden login`" }, "session"],
			[{ code: "HOST_AUTH", message: "your access to this host was removed" }, "session"],
			[{ code: "HOST_ACCESS_REMOVED", message: "anything" }, "no-access"],
			[{ code: "HOST_UNKNOWN", message: "no such host, or you may not use it" }, "no-access"],
			[{ code: "HOST_OFFLINE", message: "the host is offline" }, "offline"],
			[{ code: "HOST_OFFLINE", message: "the host is paused by an organization admin" }, "offline"],
			[{ code: "HOST_PAUSED", message: "anything" }, "paused"],
			[{ code: "HOST_EXPIRED", message: "session over" }, "expired"],
			[{ code: "HOST_DIRECT_ONLY", message: "anything" }, "direct-only"],
			[{ code: "RELAY", message: "you have 8 channels open on this host" }, "relay"],
			[{ code: "RELAY", message: "the relay is restarting; try again" }, "relay"],
		];
		for (const [frame, kind] of cases) {
			const f = relayFailureFromError({ t: "error", code: frame.code as never, message: frame.message });
			expect(f.kind).toBe(kind);
		}
	});

	test("an error frame with a code this build does not know is a relay failure with the relay's message", () => {
		expect(relayFailureOfFrame('{"t":"error","code":"HOST_FUTURE","message":"the runner is being moved"}')).toEqual({
			kind: "relay",
			message: "the runner is being moved",
		});
		expect(relayFailureOfFrame('{"t":"error","code":"HOST_PAUSED","message":"x"}')).toEqual({ kind: "paused" });
		expect(relayFailureOfFrame('{"t":"error","code":7}')).toEqual({
			kind: "relay",
			message: "an error the relay did not describe",
		});
		expect(relayFailureOfFrame('{"t":"exit","code":0}')).toBeUndefined();
		expect(relayFailureOfFrame("not json")).toBeUndefined();
	});

	test("each failure has fixed, plain copy; a line round-trips to its kind", () => {
		const copy = (f: RelayFailure) => relayFailureCopy(f);
		expect(copy({ kind: "offline" })).toBe(
			"the runner is offline: start it again on that Mac (warden host service start), or pick another with warden host ls"
		);
		expect(copy({ kind: "paused" })).toBe(
			"the runner is paused by an organization admin: ask them to resume it, or pick another with warden host ls"
		);
		expect(copy({ kind: "no-access" })).toBe("no such runner, or you do not have access");
		expect(copy({ kind: "session" })).toBe("your session has expired: run warden login");
		expect(copy({ kind: "relay", message: "you have 8 channels open on this host" })).toBe(
			"the relay: you have 8 channels open on this host"
		);
		expect(copy({ kind: "closed", code: 1012 })).toContain("the relay is restarting (1012)");
		expect(copy({ kind: "unreachable", where: "relay.test" })).toBe(
			"cannot reach the relay (relay.test): check the network and try again (retryable)"
		);
		expect(copy({ kind: "closed", code: 1006 })).toBe(
			"the relay closed the connection before the command ended (1006): try again"
		);
		const line = relayFailureLine({ kind: "paused" });
		expect(line.endsWith("\n")).toBe(true);
		expect(parseRelayFailureLine(`some noise\n${line}`)).toEqual({ kind: "paused", message: copy({ kind: "paused" }) });
		expect(parseRelayFailureLine("ssh: connect to host x port 22: Connection refused")).toBeUndefined();
	});

	test("a record whose runner is gone: the cause, then the command that fixes it", () => {
		const copy = (sameName: "one" | "none" | "several", name = "mini") =>
			relayFailureCopy({ kind: "stale-record", name, sameName });
		const gone = "the runner this host record points to is gone (removed, or you no longer have access)";
		expect(copy("one")).toBe(
			`${gone}, and another runner is now called mini: to use that one, run warden host rm mini, then try again`
		);
		expect(copy("none")).toBe(`${gone}: run warden host rm mini to forget it, then pick another with warden host ls`);
		expect(copy("several")).toBe(
			`${gone}, and several runners are now called mini: pick one with warden host add mini --cloud --host-id <id> (ids: warden host ls --json)`
		);
		const under = (sameName: "one" | "several") =>
			relayFailureCopy({
				kind: "stale-record",
				name: "mini",
				sameName,
				under: { account: "work", organizationId: "o1" },
			});
		expect(under("one")).toEndWith(
			"run warden host rm mini, then try again with WARDEN_ACCOUNT=work WARDEN_ORG=o1 set (this record's organization is not the one in use here)"
		);
		expect(under("several")).toEndWith(
			"pick one with WARDEN_ACCOUNT=work WARDEN_ORG=o1 warden host add mini --cloud --host-id <id> (ids: WARDEN_ACCOUNT=work WARDEN_ORG=o1 warden host ls --json)"
		);
		expect(copy("none", "my mac")).toContain("warden host rm 'my mac' to");
	});

	test("every failure round-trips: its line and its bare copy both read back as its kind", () => {
		const all: { [K in RelayFailure["kind"]]: Extract<RelayFailure, { kind: K }> } = {
			offline: { kind: "offline" },
			paused: { kind: "paused" },
			"no-access": { kind: "no-access" },
			"stale-record": { kind: "stale-record", name: "mini", sameName: "one" },
			session: { kind: "session" },
			expired: { kind: "expired" },
			unreachable: { kind: "unreachable", where: "relay.test" },
			closed: { kind: "closed", code: 1006 },
			"bad-relay-url": {
				kind: "bad-relay-url",
				why: "the runner's relay address is not usable (x); nothing was dialled",
			},
			"direct-only": { kind: "direct-only" },
			"tailnet-down": { kind: "tailnet-down" },
			"tailnet-off": { kind: "tailnet-off" },
			"tailnet-unreachable": { kind: "tailnet-unreachable", port: 47_600 },
			"bad-direct-url": { kind: "bad-direct-url" },
			ticket: { kind: "ticket", why: "rate limited" },
			runner: { kind: "runner", message: "this runner is busy" },
			relay: { kind: "relay", message: "busy" },
		};
		const stale = (["one", "none", "several"] as const).map(
			(sameName): RelayFailure => ({ kind: "stale-record", name: "mini", sameName })
		);
		for (const failure of [...Object.values(all), ...stale]) {
			const message = relayFailureCopy(failure);
			expect(message).not.toContain("\n");
			expect(parseRelayFailureLine(relayFailureLine(failure))).toEqual({ kind: failure.kind, message });
			expect(relayKindOfCopy(message)).toBe(failure.kind);
		}
	});
});

describe("dialRelay", () => {
	test("an error before open is unreachable (retryable), a close after open is closed mid-command", async () => {
		const a = new FakeSocket();
		const first = dialWith(a);
		a.onerror?.();
		expect(await first.done).toBe(RELAY_FAILED);
		expect(first.err.join("")).toContain("relay[unreachable]: cannot reach the relay (relay.test)");

		const b = new FakeSocket();
		const second = dialWith(b);
		b.open();
		b.onclose?.({ code: 1006 });
		expect(await second.done).toBe(RELAY_FAILED);
		expect(second.err.join("")).toContain("relay[closed]: the relay closed the connection before the command ended");
	});

	test("an error frame ends the dial with its fixed copy; exit passes the code through", async () => {
		const a = new FakeSocket();
		const first = dialWith(a);
		a.open();
		a.onmessage?.({ data: JSON.stringify({ t: "error", code: "HOST_UNKNOWN", message: "no such host" }) });
		expect(await first.done).toBe(RELAY_FAILED);
		expect(first.err.join("")).toBe("relay[no-access]: no such runner, or you do not have access\n");

		const b = new FakeSocket();
		const second = dialWith(b);
		b.open();
		b.onmessage?.({ data: JSON.stringify({ t: "exit", code: 2 }) });
		expect(await second.done).toBe(2);
		expect(second.err).toEqual([]);
	});

	test("a stdin chunk larger than one write is split", async () => {
		const socket = new FakeSocket();
		const size = 2 * RELAY_LIMITS.maxFrameBytes + 10;
		const stdin = new ReadableStream<Uint8Array>({
			start: (c) => {
				c.enqueue(new Uint8Array(size));
				c.close();
			},
		});
		const dial = dialWith(socket, undefined, stdin);
		socket.open();
		for (let i = 0; i < 50 && !socket.sent.some((f) => f.includes('"eof"')); i++) await Bun.sleep(2);
		socket.onmessage?.({ data: JSON.stringify({ t: "exit", code: 0 }) });
		expect(await dial.done).toBe(0);
		expect(Math.max(...socket.binarySizes)).toBe(SEND_MAX_BYTES);
		// each frame carries a 5-byte header
		expect(socket.binarySizes.reduce((sum, bytes) => sum + bytes - 5, 0)).toBe(size);
	});

	test("a 1012 close (relay restarting) before any output is dialled once more; twice fails with its own line", async () => {
		const a = new FakeSocket();
		const b = new FakeSocket();
		const retried = dialWith([a, b]);
		a.open();
		a.onclose?.({ code: 1012 });
		for (let i = 0; i < 50 && b.onopen === null; i++) await Bun.sleep(2);
		b.open();
		b.onmessage?.({ data: JSON.stringify({ t: "exit", code: 0 }) });
		expect(await retried.done).toBe(0);
		expect(retried.connects).toHaveLength(2);

		const c = new FakeSocket();
		const d = new FakeSocket();
		const twice = dialWith([c, d]);
		c.open();
		c.onclose?.({ code: 1012 });
		for (let i = 0; i < 50 && d.onopen === null; i++) await Bun.sleep(2);
		d.open();
		d.onclose?.({ code: 1012 });
		expect(await twice.done).toBe(RELAY_FAILED);
		expect(twice.err.join("")).toContain("relay[closed]: the relay is restarting (1012)");
	});

	test("a 1012 close after output reached the caller is not retried", async () => {
		const a = new FakeSocket();
		const once = dialWith([a, new FakeSocket()]);
		a.open();
		const { encodeData } = await import("./relay-protocol");
		a.onmessage?.({ data: encodeData(1, 0, new TextEncoder().encode("hi")).buffer });
		a.onclose?.({ code: 1012 });
		expect(await once.done).toBe(RELAY_FAILED);
		expect(once.connects).toHaveLength(1);
	});

	const RESTARTING = JSON.stringify({ t: "error", code: "RELAY", message: "the relay is restarting; try again" });

	test("the relay's error frame followed by its 1012 close is a restart: dialled once more", async () => {
		const a = new FakeSocket();
		const b = new FakeSocket();
		const retried = dialWith([a, b]);
		a.open();
		a.onmessage?.({ data: RESTARTING });
		a.onclose?.({ code: 1012 });
		for (let i = 0; i < 50 && b.onopen === null; i++) await Bun.sleep(2);
		b.open();
		b.onmessage?.({ data: JSON.stringify({ t: "exit", code: 0 }) });
		expect(await retried.done).toBe(0);
		expect(retried.connects).toHaveLength(2);
		expect(retried.err).toEqual([]);
	});

	test("an error frame followed by a normal close is final and keeps the relay's message", async () => {
		const a = new FakeSocket();
		const once = dialWith([a, new FakeSocket()]);
		a.open();
		a.onmessage?.({ data: JSON.stringify({ t: "error", code: "RELAY", message: "the host has 32 channels open" }) });
		a.onclose?.({ code: 1000 });
		expect(await once.done).toBe(RELAY_FAILED);
		expect(once.connects).toHaveLength(1);
		expect(once.err.join("")).toBe("relay[relay]: the relay: the host has 32 channels open\n");
	});

	test("an error frame with no close behind it still ends the dial", async () => {
		const a = new FakeSocket();
		const once = dialWith([a, new FakeSocket()]);
		a.open();
		a.onmessage?.({ data: RESTARTING });
		expect(await once.done).toBe(RELAY_FAILED);
		expect(once.connects).toHaveLength(1);
		expect(once.err.join("")).toContain("the relay is restarting; try again");
	});

	test("a restart after output reached the caller, or after stdin was sent, is not retried and says so", async () => {
		const line = "relay[closed]: the relay is restarting (1012): try again in a moment (retryable)\n";
		const { encodeData } = await import("./relay-protocol");
		const a = new FakeSocket();
		const output = dialWith([a, new FakeSocket()]);
		a.open();
		a.onmessage?.({ data: encodeData(1, 0, new TextEncoder().encode("hi")).buffer });
		a.onmessage?.({ data: RESTARTING });
		a.onclose?.({ code: 1012 });
		expect(await output.done).toBe(RELAY_FAILED);
		expect(output.connects).toHaveLength(1);
		expect(output.err.join("")).toBe(line);

		const c = new FakeSocket();
		const input = dialWith([c, new FakeSocket()], undefined, new Blob(["bytes"]).stream());
		c.open();
		for (let i = 0; i < 50 && c.binarySent === 0; i++) await Bun.sleep(2);
		expect(c.binarySent).toBe(1);
		c.onmessage?.({ data: RESTARTING });
		c.onclose?.({ code: 1012 });
		expect(await input.done).toBe(RELAY_FAILED);
		expect(input.connects).toHaveLength(1);
		expect(input.err.join("")).toBe(line);
	});

	test("a runner still offline on the retry after a restart is reported as the restart, not as a stopped runner", async () => {
		const offline = JSON.stringify({ t: "error", code: "HOST_OFFLINE", message: "the host is offline" });
		const a = new FakeSocket();
		const b = new FakeSocket();
		const retried = dialWith([a, b]);
		a.open();
		a.onmessage?.({ data: RESTARTING });
		a.onclose?.({ code: 1012 });
		for (let i = 0; i < 50 && b.onopen === null; i++) await Bun.sleep(2);
		b.open();
		b.onmessage?.({ data: offline });
		expect(await retried.done).toBe(RELAY_FAILED);
		expect(retried.connects).toHaveLength(2);
		expect(retried.err.join("")).toBe(
			"relay[closed]: the relay is restarting (1012): try again in a moment (retryable)\n"
		);

		const c = new FakeSocket();
		const first = dialWith(c);
		c.open();
		c.onmessage?.({ data: offline });
		expect(await first.done).toBe(RELAY_FAILED);
		expect(first.err.join("")).toContain("relay[offline]: the runner is offline");
	});
});

const MIB = 1024 * 1024;

/** A sleep that resolves only when the test says so, so a waiting sender is stepped one poll at a time. */
function polls() {
	const waiting: (() => void)[] = [];
	let count = 0;
	return {
		sleep: () => {
			count++;
			return new Promise<void>((resolve) => waiting.push(resolve));
		},
		count: () => count,
		tick: async () => {
			for (const wake of waiting.splice(0)) wake();
			await Bun.sleep(2);
		},
	};
}

const threeChunks = (bytes = 10) =>
	new ReadableStream<Uint8Array>({
		start: (c) => {
			for (let i = 0; i < 3; i++) c.enqueue(new Uint8Array(bytes));
			c.close();
		},
	});

const flow = (send: boolean) => ({ data: JSON.stringify({ t: "flow", send }) });
const exit = { data: JSON.stringify({ t: "exit", code: 0 }) };
const eofSent = (socket: FakeSocket) => socket.sent.some((f) => f.includes('"eof"'));

/** An upload that the relay has told to wait before its first chunk. */
async function heldUpload(sockets: FakeSocket | FakeSocket[] = new FakeSocket()) {
	const socket = Array.isArray(sockets) ? (sockets[0] as FakeSocket) : sockets;
	const clock = polls();
	const dial = dialWith(sockets, undefined, threeChunks(), clock.sleep);
	socket.open();
	socket.onmessage?.(flow(false));
	await Bun.sleep(5);
	return { socket, clock, dial };
}

describe("an upload and the relay's flow control", () => {
	test("nothing is sent while the relay holds the channel; it carries on when released", async () => {
		const { socket, clock, dial } = await heldUpload();
		await clock.tick();
		expect(socket.binarySent).toBe(0);
		expect(eofSent(socket)).toBe(false);
		socket.onmessage?.(flow(true));
		await clock.tick();
		expect(socket.binarySent).toBe(3);
		expect(eofSent(socket)).toBe(true);
		socket.onmessage?.(exit);
		expect(await dial.done).toBe(0);
	});

	test("it waits while its own socket has a full write unsent", async () => {
		const socket = new FakeSocket();
		socket.bufferedAmount = SEND_MAX_BYTES;
		const clock = polls();
		const dial = dialWith(socket, undefined, threeChunks(), clock.sleep);
		socket.open();
		await Bun.sleep(5);
		expect(socket.binarySent).toBe(0);
		socket.bufferedAmount = 0;
		await clock.tick();
		expect(socket.binarySent).toBe(3);
		socket.onmessage?.(exit);
		expect(await dial.done).toBe(0);
	});

	// an in-memory or cached stdin resolves in microtasks, which run ahead of anything the socket has received
	test("a frame the socket already has is read before the next data frame goes", async () => {
		const socket = new FakeSocket();
		const clock = polls();
		const send = socket.send.bind(socket);
		socket.send = (data) => {
			send(data);
			if (typeof data !== "string" && socket.binarySent === 1) setImmediate(() => socket.onmessage?.(flow(false)));
		};
		const dial = dialWith(socket, undefined, threeChunks(MIB), clock.sleep);
		socket.open();
		await Bun.sleep(5);
		const bytesSent = () => socket.binarySizes.reduce((sum, bytes) => sum + bytes, 0);
		expect(bytesSent()).toBeLessThanOrEqual(MIB);
		socket.onmessage?.(flow(true));
		await clock.tick();
		for (let i = 0; i < 50 && !eofSent(socket); i++) await Bun.sleep(2);
		expect(bytesSent()).toBeGreaterThan(3 * MIB);
		socket.onmessage?.(exit);
		expect(await dial.done).toBe(0);
	});

	test("an exit or a close while held ends the wait", async () => {
		for (const end of ["exit", "close"] as const) {
			const { socket, clock, dial } = await heldUpload();
			if (end === "exit") socket.onmessage?.(exit);
			else socket.onclose?.({ code: 1006 });
			expect(await dial.done).toBe(end === "exit" ? 0 : RELAY_FAILED);
			await clock.tick();
			const polled = clock.count();
			await clock.tick();
			expect(clock.count()).toBe(polled);
			expect(socket.binarySent).toBe(0);
		}
	});

	test("a relay restart while still held retries with every byte", async () => {
		const second = new FakeSocket();
		const { socket, clock, dial } = await heldUpload([new FakeSocket(), second]);
		socket.onclose?.({ code: 1012 });
		for (let i = 0; i < 50 && second.onopen === null; i++) await Bun.sleep(2);
		second.open();
		await clock.tick();
		await Bun.sleep(5);
		expect(second.binarySizes).toEqual([15, 15, 15]);
		expect(socket.binarySent).toBe(0);
		second.onmessage?.(exit);
		expect(await dial.done).toBe(0);
	});
});
