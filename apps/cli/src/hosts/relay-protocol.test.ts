import { describe, expect, test } from "bun:test";
import { relayFailureOfFrame } from "./relay-dial";
import golden from "./relay-frames.golden.json";
import {
	CHECK_CAP,
	DIRECT_CAP,
	decodeControl,
	decodeData,
	encodeControl,
	encodeData,
	HOST_CAPS,
	isTailnetAddr,
	RELAY_CLOSE,
	RELAY_ERROR_CODES,
	RELAY_LIMITS,
	RELAY_PROTO,
	type RelayControl,
	STAT_INTERVAL_MS,
	STAT_JITTER,
	STAT_MISSED_OFFLINE,
	STREAM,
	type Stream,
	UPDATE_CAP,
} from "./relay-protocol";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const unhex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "hex"));

function isStream(n: number): n is Stream {
	return n === STREAM.stdin || n === STREAM.stdout || n === STREAM.stderr;
}

const STAT: RelayControl = {
	t: "stat",
	enforced: true,
	host: { totalMemGb: 36, perfCores: 10, effCores: 4 },
	budget: { memMb: 27648, cpu: 6, maxUnits: null },
	usage: { memMb: 5888, units: 3, ios: { booted: 1 }, android: { booted: 1 } },
	pressure: "normal",
	blocked: { ios: null, android: "cpu-budget" },
	queue: { depth: 2, byReason: { "cpu-budget": 1, "behind-earlier": 1 } },
	measured: { memUsedPct: 61.5, cpuUsedPct: 23 },
	activeOwners: 2,
};

describe("relay frames", () => {
	test("a data frame carries its stream and channel, then the bytes", () => {
		const frame = encodeData(STREAM.stdout, 7, new TextEncoder().encode("hi"));
		expect([...frame.slice(0, 5)]).toEqual([1, 0, 0, 0, 7]);
		const back = decodeData(frame);
		expect(back?.stream).toBe(STREAM.stdout);
		expect(back?.ch).toBe(7);
		expect(new TextDecoder().decode(back?.payload)).toBe("hi");
		expect(decodeData(new Uint8Array([9, 0, 0, 0, 1]))).toBeUndefined();
		expect(decodeData(new Uint8Array([1, 0]))).toBeUndefined();
	});

	test("control frames: only the known shapes, every field checked", () => {
		expect(
			decodeControl('{"t":"open","ch":1,"cmd":["ls","--json"],"owner":{"machineId":"m1","user":"me@x.nz"}}')
		).toEqual({ t: "open", ch: 1, cmd: ["ls", "--json"], owner: { machineId: "m1", user: "me@x.nz" } });
		expect(decodeControl('{"t":"open","cmd":["ls"]}')).toEqual({ t: "open", cmd: ["ls"] });
		expect(decodeControl('{"t":"eof","ch":1}')).toEqual({ t: "eof", ch: 1 });
		expect(decodeControl('{"t":"exit","ch":1,"code":3}')).toEqual({ t: "exit", ch: 1, code: 3 });
		expect(decodeControl('{"t":"error","code":"HOST_OFFLINE","message":"down"}')).toEqual({
			t: "error",
			code: "HOST_OFFLINE",
			message: "down",
		});
		for (const bad of ['{"t":"open","ch":1,"cmd":"ls"}', '{"t":"exit","ch":1}', '{"t":"nope"}', "not json", "[]"]) {
			expect(decodeControl(bad)).toBeUndefined();
		}
	});
});

describe("relay protocol v2 frames", () => {
	const frames: RelayControl[] = [
		{ t: "hello", proto: 2, version: "0.0.0-example", os: "darwin", arch: "arm64", caps: ["stat", "policy"] },
		STAT,
		{ t: "policy", maxDevices: 4, maxMemPct: 80, maxCpuPct: 75, exclusive: false },
		{ t: "policy", maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: true },
		{ t: "open", ch: 3, cmd: ["ls"], owner: { machineId: "m1", user: "u1", org: "o1" } },
		{ t: "open", cmd: ["ls"] },
		{ t: "eof", ch: 3 },
		{ t: "exit", code: 0 },
		{ t: "error", code: "RELAY", message: "relay failed" },
	];

	for (const frame of frames) {
		test(`${frame.t} round-trips through encode and decode`, () => {
			expect(decodeControl(encodeControl(frame))).toStrictEqual(frame);
		});
	}

	test("hello keeps a cap it does not know", () => {
		const back = decodeControl('{"t":"hello","proto":2,"version":"1","os":"darwin","arch":"arm64","caps":["later"]}');
		expect(back).toStrictEqual({ t: "hello", proto: 2, version: "1", os: "darwin", arch: "arm64", caps: ["later"] });
	});

	test("an open from a proto 1 relay (owner without org) still decodes, and no org is invented", () => {
		const back = decodeControl('{"t":"open","ch":3,"cmd":["ls"],"owner":{"machineId":"m1","user":"u1"}}');
		expect(back).toStrictEqual({ t: "open", ch: 3, cmd: ["ls"], owner: { machineId: "m1", user: "u1" } });
	});

	test("unknown extra keys are dropped, so a stat never carries names, labels, paths, pids, udids or lease ids", () => {
		const leaky = {
			...STAT,
			user: "someone",
			labels: ["x"],
			usage: { ...STAT.usage, ios: { booted: 1, udids: ["U"] }, leaseIds: ["L"] },
			host: { ...STAT.host, name: "a-mac", pid: 1 },
		};
		const back = decodeControl(JSON.stringify(leaky));
		expect(back).toStrictEqual(STAT);
		const wide = { ...STAT, user: "someone" };
		expect(JSON.parse(encodeControl(wide))).not.toHaveProperty("user");
	});

	test("a queue reason this build does not know is dropped, not kept", () => {
		const text = JSON.stringify({ ...STAT, queue: { depth: 2, byReason: { "cpu-budget": 1, later: 1, other: "x" } } });
		expect(decodeControl(text)).toStrictEqual({ ...STAT, queue: { depth: 2, byReason: { "cpu-budget": 1 } } });
	});
});

describe("golden frames (copied verbatim by the server)", () => {
	test("every error code has a relay->laptop example; proto stays 2 (the newer codes are additive)", () => {
		expect([...RELAY_ERROR_CODES]).toEqual([
			"HOST_OFFLINE",
			"HOST_PAUSED",
			"HOST_EXPIRED",
			"HOST_UNKNOWN",
			"HOST_AUTH",
			"HOST_ACCESS_REMOVED",
			"HOST_DIRECT_ONLY",
			"RELAY",
		]);
		const errors = golden.control.filter((c) => c.json.t === "error");
		expect(errors.every((c) => c.direction === "relay->laptop")).toBe(true);
		expect(errors.map((c) => c.name)).toEqual([
			"error.dial",
			"error.paused",
			"error.access-removed",
			"error.direct-only",
		]);
		expect(RELAY_PROTO).toBe(2);
	});

	test("a direct-deny stands without its message when that is empty or not text", () => {
		const bare = { t: "direct-deny", id: 7, code: "RELAY" } as const;
		for (const message of ["", 5, null]) {
			expect(decodeControl(JSON.stringify({ ...bare, message }))).toEqual(bare);
		}
	});

	test("is proto 2 and covers every control frame type", () => {
		expect(golden.proto).toBe(RELAY_PROTO);
		const types = new Set(golden.control.map((c) => c.json.t));
		expect([...types].sort()).toEqual([
			"check-now",
			"checked",
			"direct-check",
			"direct-closed",
			"direct-deny",
			"direct-end",
			"direct-grant",
			"direct-ready",
			"eof",
			"error",
			"exit",
			"flow",
			"golden-build",
			"golden-list",
			"golden-state",
			"hello",
			"open",
			"policy",
			"stat",
			"update-now",
			"update-state",
		]);
		expect(golden.data.length).toBeGreaterThanOrEqual(3);
		expect(golden.invalid.length).toBeGreaterThanOrEqual(10);
	});

	for (const frame of golden.control) {
		test(`control ${frame.name} decodes and re-encodes to the same JSON`, () => {
			const back = decodeControl(JSON.stringify(frame.json));
			expect(back).toBeDefined();
			if (back === undefined) return;
			expect(JSON.parse(encodeControl(back))).toStrictEqual(frame.json);
			expect(encodeControl(back)).toBe(JSON.stringify(frame.json));
		});
	}

	for (const frame of golden.data) {
		test(`data ${frame.name} decodes and re-encodes to the same bytes`, () => {
			const back = decodeData(unhex(frame.hex));
			expect<number | undefined>(back?.stream).toBe(frame.stream);
			expect(back?.ch).toBe(frame.ch);
			expect(hex(back?.payload ?? new Uint8Array())).toBe(frame.payloadHex);
			if (!isStream(frame.stream)) throw new Error(`bad stream ${frame.stream}`);
			expect(hex(encodeData(frame.stream, frame.ch, unhex(frame.payloadHex)))).toBe(frame.hex);
		});
	}

	for (const frame of golden.invalid) {
		test(`invalid ${frame.name} decodes to undefined`, () => {
			expect(decodeControl(frame.text)).toBeUndefined();
		});
	}
});

describe("tailnet-only runners", () => {
	test("a policy with no network leaves the key out: the runner takes relayed commands", () => {
		const policy: RelayControl = { t: "policy", maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false };
		expect(encodeControl(policy)).not.toContain("network");
		expect(decodeControl(encodeControl(policy))).toStrictEqual(policy);
	});

	test("only an address in Tailscale's range with a port is a runner's direct address", () => {
		for (const good of ["100.64.0.0:1", "100.127.255.255:65535"]) expect(isTailnetAddr(good)).toBe(true);
		for (const bad of ["100.64.0.256:1", "100.64.0:1", "[fd7a:115c:a1e0::9]:1", " 100.64.0.9:1", "100.64.0.9:01"]) {
			expect(isTailnetAddr(bad)).toBe(false);
		}
	});

	test("a relayed dial to one is told apart, so it can be made over the tailnet instead", () => {
		const refused = golden.control.find((c) => c.name === "error.direct-only");
		expect(relayFailureOfFrame(JSON.stringify(refused?.json))).toEqual({ kind: "direct-only" });
	});

	test("extra keys on a direct frame never reach the wire", () => {
		const wide = { t: "direct-ready" as const, addr: null, hostname: "a-mac" };
		expect(encodeControl(wide)).toBe('{"t":"direct-ready","addr":null}');
	});
});

describe("runners that update themselves", () => {
	test("a policy from a relay that does not manage updates leaves autoUpdate out", () => {
		const policy: RelayControl = { t: "policy", maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false };
		expect(encodeControl(policy)).toBe(
			'{"t":"policy","maxDevices":null,"maxMemPct":null,"maxCpuPct":null,"exclusive":false}'
		);
	});

	test("update-now can carry no version, URL or command: extra keys are dropped", () => {
		const text = '{"t":"update-now","version":"9.9.9","registry":"https://example.com"}';
		expect(decodeControl(text)).toStrictEqual({ t: "update-now" });
		const wide = { t: "update-now" as const, version: "9.9.9" };
		expect(encodeControl(wide)).toBe('{"t":"update-now"}');
	});

	test("extra keys on an update-state never reach the wire", () => {
		const wide = { t: "update-state" as const, state: "failed" as const, latest: null, reason: null, path: "/x" };
		expect(encodeControl(wide)).toBe('{"t":"update-state","state":"failed","latest":null,"reason":null}');
	});

	test("the cap is its own word", () => {
		expect(UPDATE_CAP).toBe("update");
	});
});

describe("runners that answer a check", () => {
	test("a check can carry nothing but its number: extra keys are dropped", () => {
		expect(decodeControl('{"t":"check-now","id":3,"cmd":["ls"]}')).toStrictEqual({ t: "check-now", id: 3 });
		const wide = { t: "checked" as const, id: 3, fresh: true, addr: "100.64.0.1:1" };
		expect(encodeControl(wide)).toBe('{"t":"checked","id":3,"fresh":true}');
	});

	test("the cap is its own word", () => {
		expect(CHECK_CAP).toBe("check");
	});
});

describe("relay constants", () => {
	test("limits, stat timing and known caps", () => {
		expect(RELAY_PROTO).toBe(2);
		expect(RELAY_LIMITS).toEqual({
			maxFrameBytes: 1024 * 1024,
			maxCmdWords: 64,
			maxCmdBytes: 16 * 1024,
			maxChannelsPerHost: 32,
			maxChannelsPerUser: 8,
		});
		expect(STAT_INTERVAL_MS).toBe(15_000);
		expect(STAT_JITTER).toBe(0.2);
		expect(STAT_MISSED_OFFLINE).toBe(4);
		// `direct` is not advertised until the runner can serve it
		expect(HOST_CAPS).toEqual(["stat", "policy"]);
		expect(DIRECT_CAP).toBe("direct");
	});

	test("close codes keep the meanings the uplink already gives them", () => {
		expect(RELAY_CLOSE).toEqual({ tokenRefused: 4401, tokenRevoked: 4403, replaced: 4409, sessionEnded: 4410 });
	});
});
