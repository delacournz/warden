import { describe, expect, test } from "bun:test";
import { formatAge, isWatchEnded, ownerLabel, parseSessions } from "./sessions.ts";

const NOW = 1_000_000_000;
const APP_PID = 4242;
const APP = { pid: APP_PID, session: null };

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
		expect(parseSessions(ls, APP, NOW)).toEqual([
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

	test("a hosted device is a session too, marked as one", () => {
		const hosted = {
			id: "l_cloud",
			resource: { kind: "remote-device", platform: "android", id: "D1", name: "Pixel 8" },
			owner: { kind: "user", pid: APP_PID, cwd: "/" },
			acquiredAt: NOW,
			state: "alive",
		};
		expect(parseSessions({ leases: [hosted] }, APP, NOW)[0]).toMatchObject({
			device: "Pixel 8",
			hosted: true,
			mine: true,
		});
	});

	test("where the CLI runs in WSL, the app's leases are the ones under its session id, never a same-numbered pid's", () => {
		const lease = (id: string, owner: unknown) => ({
			id,
			resource: { kind: "device", platform: "android", id, name: id },
			owner,
			acquiredAt: NOW,
			state: "alive",
		});
		const leases = [
			lease("a", { kind: "agent", sessionId: "warden-desktop-4242", cwd: "/" }),
			lease("b", { kind: "user", pid: APP_PID, cwd: "/" }),
		];
		const wsl = { pid: APP_PID, session: "warden-desktop-4242" };
		expect(parseSessions({ leases }, wsl, NOW).map((s) => [s.owner, s.mine])).toEqual([
			["this app", true],
			["terminal (pid 4242)", false],
		]);
	});

	test("anything that is not ls JSON is no sessions", () => {
		expect(parseSessions(null, APP, NOW)).toEqual([]);
		expect(parseSessions({ leases: "x" }, APP, NOW)).toEqual([]);
	});
});

describe("ownerLabel", () => {
	test("names each kind of owner", () => {
		expect(ownerLabel({ kind: "user", pid: 7, cwd: "/" }, APP)).toBe("terminal (pid 7)");
		expect(ownerLabel({ kind: "user", pid: 7, cwd: "/", tty: "/dev/ttys003" }, APP)).toBe("terminal ttys003");
		expect(ownerLabel({ kind: "ci", runId: "12" }, APP)).toBe("CI run 12");
		expect(ownerLabel({ kind: "host", machineId: "m", user: "sam" }, APP)).toBe("sam's laptop (warden host)");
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
