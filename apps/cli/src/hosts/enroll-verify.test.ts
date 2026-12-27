import { describe, expect, test } from "bun:test";
import { verifyCredential } from "./enroll-verify";
import { decodeControl, decodeData, RELAY_PROTO, STREAM } from "./relay-protocol";
import type { Connect, UplinkSocket } from "./uplink";

const CREDENTIAL = "whc_c2VjcmV0SG9zdENyZWRlbnRpYWw";
const POLICY = { t: "policy", maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false };
const hello = { version: "1.2.3", os: "darwin", arch: "arm64" };

/** The relay's end of the probe, driven by hand. */
function fakeRelaySide() {
	const sent: (string | Uint8Array)[] = [];
	const dialled: { url: string; headers: Record<string, string> }[] = [];
	const closes: number[] = [];
	let handlers: Parameters<UplinkSocket["on"]>[0] | undefined;
	const connect: Connect = (url, headers) => {
		dialled.push({ url, headers });
		return {
			bufferedAmount: () => 0,
			send: (frame) => void sent.push(frame),
			close: (code) => {
				closes.push(code);
				handlers?.close(code);
			},
			on: (h) => {
				handlers = h;
			},
		};
	};
	return {
		connect,
		sent,
		dialled,
		closes,
		open: () => handlers?.open(),
		frame: (frame: object | string) => handlers?.message(typeof frame === "string" ? frame : JSON.stringify(frame)),
		close: (code: number) => handlers?.close(code),
	};
}

function probe(timeoutMs = 5_000) {
	const relay = fakeRelaySide();
	const verdict = verifyCredential({
		relayUrl: "wss://relay.example.test",
		credential: CREDENTIAL,
		hello,
		connect: relay.connect,
		timeoutMs,
	});
	return { relay, verdict };
}

describe("verifyCredential", () => {
	test("accepted only on the relay's policy: hello first, then a normal close", async () => {
		const { relay, verdict } = probe();
		expect(relay.dialled).toEqual([
			{ url: "wss://relay.example.test/v1/hosts/uplink", headers: { Authorization: `Bearer ${CREDENTIAL}` } },
		]);
		relay.open();
		expect(relay.sent).toHaveLength(1);
		expect(decodeControl(String(relay.sent[0]))).toMatchObject({ t: "hello", proto: RELAY_PROTO, ...hello });
		expect(relay.closes).toEqual([]);
		relay.frame(POLICY);
		expect(await verdict).toEqual({ kind: "accepted" });
		expect(relay.closes).toEqual([1000]);
	});

	test.each([4401, 4403])("a socket that opens and is then closed with %d is refused", async (code) => {
		const { relay, verdict } = probe();
		relay.open();
		relay.close(code);
		expect(await verdict).toEqual({ kind: "refused", code });
	});

	test.each([1006, 1011, 1012, 4409])("a close with %d proves nothing either way", async (code) => {
		const { relay, verdict } = probe();
		relay.open();
		relay.close(code);
		expect(await verdict).toEqual({ kind: "unconfirmed", why: expect.stringContaining(String(code)) });
	});

	test("open and then silence, or frames that are not a policy, is unconfirmed after the timeout", async () => {
		const { relay, verdict } = probe(20);
		relay.open();
		relay.frame("not json");
		relay.frame({ t: "policy", maxDevices: "many" });
		expect(await verdict).toEqual({ kind: "unconfirmed", why: expect.stringContaining("no answer") });
		expect(relay.closes).toEqual([1000]);
	});

	test("a connect that throws is unconfirmed and never carries the credential", async () => {
		const verdict = await verifyCredential({
			relayUrl: "wss://relay.example.test",
			credential: CREDENTIAL,
			hello,
			connect: () => {
				throw new Error(`bad header ${CREDENTIAL}`);
			},
		});
		expect(verdict.kind).toBe("unconfirmed");
		expect(JSON.stringify(verdict)).not.toContain(CREDENTIAL);
	});

	test("a command that arrives during the check is refused on its channel, never run", async () => {
		const { relay, verdict } = probe();
		relay.open();
		relay.frame({ t: "open", ch: 7, cmd: ["warden", "claim", "ios"], owner: { machineId: "m", user: "u", org: "o" } });
		const [, stderr, exit] = relay.sent;
		const data = stderr instanceof Uint8Array ? decodeData(stderr) : undefined;
		expect(data).toMatchObject({ stream: STREAM.stderr, ch: 7 });
		expect(decodeControl(String(exit))).toEqual({ t: "exit", ch: 7, code: 2 });
		relay.frame(POLICY);
		expect(await verdict).toEqual({ kind: "accepted" });
	});
});

describe("verifyCredential over a real WebSocket", () => {
	/** Takes every socket, then, like the relay, judges the bearer once `hello` is in. */
	function relayServer() {
		return Bun.serve<{ bearer: string }>({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (req, server) =>
				server.upgrade(req, { data: { bearer: req.headers.get("authorization") ?? "" } })
					? undefined
					: new Response(null, { status: 400 }),
			websocket: {
				message: (ws) => {
					if (ws.data.bearer === `Bearer ${CREDENTIAL}`) ws.send(JSON.stringify(POLICY));
					else ws.close(4401, "credential refused");
				},
			},
		});
	}

	test("the right credential is accepted, the enrollment code itself is refused, a stopped relay is unconfirmed", async () => {
		const server = relayServer();
		const relayUrl = `ws://127.0.0.1:${server.port}`;
		const ask = (credential: string) => verifyCredential({ relayUrl, credential, hello, timeoutMs: 5_000 });
		try {
			expect(await ask(CREDENTIAL)).toEqual({ kind: "accepted" });
			expect(await ask("wre_Q2xhdWRlRW5yb2xtZW50Q29kZQ")).toEqual({ kind: "refused", code: 4401 });
		} finally {
			await server.stop(true);
		}
		expect((await ask(CREDENTIAL)).kind).toBe("unconfirmed");
	});
});
