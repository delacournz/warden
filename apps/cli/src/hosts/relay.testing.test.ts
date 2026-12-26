import { afterEach, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { type FakeRelay, startFakeRelay } from "./relay.testing";
import { dialRelay, dialUrl } from "./relay-dial";
import { decodeControl, encodeData, STREAM } from "./relay-protocol";

const MIB = 1024 * 1024;
const UPLINK = `${import.meta.dir}/uplink.ts`;

/**
 * The real uplink in its own process (the relay's event loop must keep sending while the runner lags), each channel
 * slow to take a frame. A channel exits 0 only when as many MiB came through as its command's last word says.
 */
const SLOW_UPLINK = `
const [relayUrl, module] = process.argv.slice(1);
const { serveUplink } = await import(module);
const empty = () => new ReadableStream({ start: (c) => c.close() });
await serveUplink({
	relayUrl,
	hostToken: "host-token",
	organizationId: "org-1",
	hello: { version: "0.0.0-test", os: "darwin", arch: "arm64" },
	env: {},
	spawn: (_argv, env) => {
		const expected = Number(env.SSH_ORIGINAL_COMMAND.split(" ").at(-1).replaceAll("'", "")) * 1024 * 1024;
		let received = 0;
		let finish;
		const exited = new Promise((resolve) => { finish = resolve; });
		return {
			write: (c) => { received += c.byteLength; Bun.sleepSync(5); },
			end: () => finish(received === expected ? 0 : 3),
			kill: () => finish(137),
			stdout: empty(),
			stderr: empty(),
			exited,
		};
	},
});
`;

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0).reverse()) c();
});

function relayOf(o: { bufferMaxBytes?: number } = {}): FakeRelay {
	const relay = startFakeRelay({ hostToken: "host-token", userToken: "user-token", ...o });
	cleanups.push(() => relay.stop());
	return relay;
}

async function until(done: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10);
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

/** An uplink that upgrades and then never reads again: what a runner far behind looks like to the relay. */
async function stalledHost(relay: FakeRelay): Promise<void> {
	const { port, hostname } = new URL(relay.url);
	const socket = connect(Number(port), hostname);
	cleanups.push(() => socket.destroy());
	const head = [
		"GET /v1/hosts/uplink HTTP/1.1",
		`Host: ${hostname}:${port}`,
		"Upgrade: websocket",
		"Connection: Upgrade",
		"Sec-WebSocket-Version: 13",
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
		"Authorization: Bearer host-token",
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
}

async function slowRunner(relay: FakeRelay): Promise<void> {
	const uplink = Bun.spawn([process.execPath, "-e", SLOW_UPLINK, relay.relayUrl, UPLINK], {
		stdout: "ignore",
		stderr: "inherit",
	});
	cleanups.push(() => uplink.kill("SIGKILL"));
	await until(() => relay.hostFrames.some((f) => f.t === "hello"));
}

/** A dialer of an older CLI: it sends everything at once and ignores every `flow` frame. */
function deafUpload(relay: FakeRelay, chunks: number) {
	const url = dialUrl(relay.relayUrl, relay.hostId);
	if (!url.success) throw new Error(url.error);
	const ws = new WebSocket(url.data, { headers: { Authorization: "Bearer user-token" } });
	cleanups.push(() => ws.close());
	const got: string[] = [];
	ws.onmessage = (e: MessageEvent) => got.push(String(e.data));
	ws.onopen = () => {
		ws.send(JSON.stringify({ t: "open", cmd: ["warden", "__host-recv"] }));
		const frame = encodeData(STREAM.stdin, 0, new Uint8Array(MIB - 5));
		for (let i = 0; i < chunks; i++) ws.send(frame);
	};
	return got;
}

describe("fake relay uploads", () => {
	test("an upload far bigger than the relay's buffer reaches a slow runner whole", async () => {
		const relay = relayOf();
		await slowRunner(relay);
		// the channel's exit code says whether every byte arrived
		expect(await upload(relay, 300)).toEqual({ code: 0, err: "" });
	}, 60_000);

	test("a bulk upload does not end the other channel of the same runner", async () => {
		const relay = relayOf();
		await slowRunner(relay);
		const bulk = upload(relay, 200);
		await until(() => relay.dataFrames.length > 32);
		expect(await upload(relay, 2)).toEqual({ code: 0, err: "" });
		expect(await bulk).toEqual({ code: 0, err: "" });
	}, 60_000);

	test("a dialer waits for a stalled runner instead of being ended", async () => {
		const relay = relayOf();
		await stalledHost(relay);
		const dial = upload(relay, 64);
		expect(await Promise.race([dial, Bun.sleep(1500).then(() => "waiting")])).toBe("waiting");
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
