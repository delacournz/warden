import { afterEach, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { type FakeRelay, startFakeRelay } from "./relay.testing";
import { dialRelay, dialUrl, RELAY_FAILED } from "./relay-dial";

const MIB = 1024 * 1024;
const UPLINK = `${import.meta.dir}/uplink.ts`;

/**
 * An uplink in its own process (the relay's event loop must keep sending while the runner lags) whose channel is slow
 * to take each frame; it exits 0 only when all 120 MiB came through.
 */
const SLOW_UPLINK = `
const [relayUrl, module] = process.argv.slice(1);
const { serveUplink } = await import(module);
let received = 0;
let finish;
const exited = new Promise((resolve) => { finish = resolve; });
const empty = () => new ReadableStream({ start: (c) => c.close() });
await serveUplink({
	relayUrl,
	hostToken: "host-token",
	organizationId: "org-1",
	hello: { version: "0.0.0-test", os: "darwin", arch: "arm64" },
	env: {},
	spawn: () => ({
		write: (c) => { received += c.byteLength; Bun.sleepSync(5); },
		end: () => finish(received === 120 * 1024 * 1024 ? 0 : 3),
		kill: () => finish(137),
		stdout: empty(),
		stderr: empty(),
		exited,
	}),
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
		cmd: ["warden", "__host-recv"],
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

describe("fake relay uploads", () => {
	test("an upload far bigger than Bun's default socket backlog reaches a slow runner whole", async () => {
		const relay = relayOf();
		const uplink = Bun.spawn([process.execPath, "-e", SLOW_UPLINK, relay.relayUrl, UPLINK], {
			stdout: "ignore",
			stderr: "inherit",
		});
		cleanups.push(() => uplink.kill("SIGKILL"));
		await until(() => relay.hostFrames.some((f) => f.t === "hello"));
		// the channel's exit code says whether every byte arrived
		expect(await upload(relay, 120)).toEqual({ code: 0, err: "" });
	}, 60_000);

	test("a runner too far behind fails the upload with the reason, never with a hole in it", async () => {
		const relay = relayOf({ bufferMaxBytes: 4 * MIB });
		await stalledHost(relay);
		const r = await upload(relay, 64);
		expect(r.code).toBe(RELAY_FAILED);
		expect(r.err).toContain("a frame to the runner would have been dropped");
	}, 30_000);
});
