import { describe, expect, test } from "bun:test";
import { formatAge, isWatchEnded, ownerLabel, parseSessions } from "./sessions.ts";

const NOW = 1_000_000_000;
const APP_PID = 4242;

const ls = {
	leases: [
		{
			id: "l_mine",
			resource: { kind: "device", platform: "ios", id: "U1", name: "iPhone 17" },
			owner: { kind: "user", pid: APP_PID, cwd: "/" },
			acquiredAt: NOW - 90_000,
			heartbeatAt: NOW - 1_000,
			ttlMs: 1_800_000,
			state: "alive",
		},
		{
			id: "l_agent",
			resource: {
				kind: "host-device",
				host: "mac-mini",
				remoteLeaseId: "R1",
				platform: "android",
				id: "S1",
				name: "Pixel 9",
			},
			owner: { kind: "agent", sessionId: "3f2a9c1e-aaaa", cwd: "/w", repo: "warden" },
			label: "e2e",
			acquiredAt: NOW - 3_700_000,
			heartbeatAt: NOW - 5_000,
			ttlMs: 300_000,
			state: "stale",
		},
		{
			id: "l_port",
			resource: { kind: "port", port: 8081 },
			owner: { kind: "ci", runId: "9" },
			acquiredAt: NOW,
			heartbeatAt: NOW,
			ttlMs: 1,
			state: "alive",
		},
		{ id: "bad" },
	],
};

describe("parseSessions", () => {
	test("device leases only, newest first, with who holds them and whether the dashboard does", () => {
		expect(parseSessions(ls, APP_PID, NOW)).toEqual([
			{
				id: "l_mine",
				platform: "ios",
				device: "iPhone 17",
				owner: "this app",
				mine: true,
				alive: true,
				ageMs: 90_000,
			},
			{
				id: "l_agent",
				platform: "android",
				device: "Pixel 9",
				host: "mac-mini",
				owner: "agent 3f2a9c1e · warden",
				mine: false,
				alive: false,
				label: "e2e",
				ageMs: 3_700_000,
			},
		]);
	});

	test("anything that is not ls JSON is no sessions", () => {
		expect(parseSessions(null, APP_PID, NOW)).toEqual([]);
		expect(parseSessions({ leases: "x" }, APP_PID, NOW)).toEqual([]);
	});
});

describe("ownerLabel", () => {
	test("names each kind of owner", () => {
		expect(ownerLabel({ kind: "user", pid: 7, cwd: "/" }, APP_PID)).toBe("terminal (pid 7)");
		expect(ownerLabel({ kind: "user", pid: 7, cwd: "/", tty: "/dev/ttys003" }, APP_PID)).toBe("terminal ttys003");
		expect(ownerLabel({ kind: "ci", runId: "12" }, APP_PID)).toBe("CI run 12");
		expect(ownerLabel({ kind: "host", machineId: "m", user: "sam" }, APP_PID)).toBe("sam's laptop (warden host)");
	});
});

describe("formatAge", () => {
	test("s, m, h m", () => {
		expect(formatAge(42_000)).toBe("42s");
		expect(formatAge(5 * 60_000)).toBe("5m");
		expect(formatAge(3_700_000)).toBe("1h 1m");
	});
});

describe("isWatchEnded", () => {
	test("only the watcher's own end marker", () => {
		expect(isWatchEnded({ watch: "ended" })).toBe(true);
		expect(isWatchEnded({ type: "granted" })).toBe(false);
	});
});
