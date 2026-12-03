import { describe, expect, test } from "bun:test";
import { CLOUDFLARE_STUN, iceServersFor, resolveIce } from "./ice";

const SECRET = '[{"urls":"turn:t.example:3478","username":"u","credential":"hunter2"}]';

describe("resolveIce mode", () => {
	test("--ice > WARDEN_STREAM_ICE > warden.config.ts stream.ice > auto", () => {
		const mode = (input: Parameters<typeof resolveIce>[0]) => {
			const r = resolveIce(input);
			return r.success ? r.data.mode : r.error.code;
		};
		expect(mode({ env: {} })).toBe("auto");
		expect(mode({ env: {}, config: "lan" })).toBe("lan");
		expect(mode({ env: { WARDEN_STREAM_ICE: "auto" }, config: "lan" })).toBe("auto");
		expect(mode({ flag: "lan", env: { WARDEN_STREAM_ICE: "auto" }, config: "auto" })).toBe("lan");
		expect(mode({ env: { WARDEN_STREAM_ICE: "" }, config: "lan" })).toBe("lan");
	});

	test("turn without TURN servers needs warden cloud: USAGE, from any source", () => {
		for (const input of [{ flag: "turn", env: {} }, { env: { WARDEN_STREAM_ICE: "turn" } }]) {
			const r = resolveIce(input);
			expect(r.success).toBe(false);
			if (!r.success) {
				expect(r.error.code).toBe("USAGE");
				expect(r.error.message).toContain("needs warden login (warden cloud)");
			}
		}
	});

	test("a caller that can fetch warden cloud TURN (warden view) takes turn before it has servers", () => {
		for (const input of [{ flag: "turn", env: {} }, { env: { WARDEN_STREAM_ICE: "turn" } }]) {
			const r = resolveIce({ ...input, cloud: true });
			expect(r.success && r.data).toEqual({ mode: "turn", servers: [] });
		}
		expect(resolveIce({ flag: "auto", env: {}, cloud: true })).toEqual({
			success: true,
			data: { mode: "auto", servers: [] },
		});
	});

	test("turn with TURN servers (stdin, flag or env) is relay only: __device-stream on a host takes it", () => {
		expect(resolveIce({ flag: "turn", servers: SECRET, serversFrom: "the stdin config line", env: {} })).toEqual({
			success: true,
			data: { mode: "turn", servers: [{ urls: ["turn:t.example:3478"], username: "u", credential: "hunter2" }] },
		});
		expect(resolveIce({ env: { WARDEN_STREAM_ICE: "turn", WARDEN_STREAM_ICE_SERVERS: SECRET } }).success).toBe(true);
	});

	test("anything else is USAGE naming where it came from", () => {
		const r = resolveIce({ env: { WARDEN_STREAM_ICE: "relay" } });
		expect(r.success).toBe(false);
		if (!r.success) expect(r.error.message).toContain("WARDEN_STREAM_ICE");
	});
});

describe("resolveIce servers (BYO TURN)", () => {
	test("--ice-servers > WARDEN_STREAM_ICE_SERVERS; the array or the wrapped object; urls string or array", () => {
		const env = { WARDEN_STREAM_ICE_SERVERS: SECRET };
		const fromEnv = resolveIce({ env });
		expect(fromEnv.success && fromEnv.data.servers).toEqual([
			{ urls: ["turn:t.example:3478"], username: "u", credential: "hunter2" },
		]);
		const flag = resolveIce({ servers: '{"iceServers":[{"urls":["stun:s.example:3478"]}]}', env });
		expect(flag.success && flag.data.servers).toEqual([{ urls: ["stun:s.example:3478"] }]);
		const none = resolveIce({ env: {} });
		expect(none.success && none.data.servers).toEqual([]);
	});

	test("a bad value is USAGE and never echoes it", () => {
		for (const bad of [
			'{"credential":"hunter2"',
			'[{"credential":"hunter2"}]',
			'[{"urls":5,"credential":"hunter2"}]',
		]) {
			const r = resolveIce({ servers: bad, env: {} });
			expect(r.success).toBe(false);
			if (!r.success) {
				expect(r.error.code).toBe("USAGE");
				expect(r.error.message).not.toContain("hunter2");
				expect(r.error.message).toContain("--ice-servers");
			}
		}
		const env = resolveIce({ env: { WARDEN_STREAM_ICE_SERVERS: "nope hunter2" } });
		expect(!env.success && env.error.message).toContain("WARDEN_STREAM_ICE_SERVERS");
		expect(!env.success && env.error.message).not.toContain("hunter2");
	});
});

describe("iceServersFor", () => {
	test("auto = Cloudflare's public STUN plus any given; lan = none", () => {
		expect(CLOUDFLARE_STUN).toEqual({ urls: ["stun:stun.cloudflare.com:3478"] });
		expect(iceServersFor("auto", [])).toEqual([CLOUDFLARE_STUN]);
		const turn = { urls: ["turn:t:3478"], username: "u", credential: "c" };
		expect(iceServersFor("auto", [turn])).toEqual([CLOUDFLARE_STUN, turn]);
		expect(iceServersFor("lan", [turn])).toEqual([]);
	});
});
