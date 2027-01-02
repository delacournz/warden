import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { putHost } from "@delacour/warden-core/hosts/registry";
import type { HostDeviceResource, Owner } from "@delacour/warden-core/types";
import { uiDir } from "../agent-ui/paths";
import { FAKE_RTC_ICE, FAKE_TURN_CREDENTIAL, fakeServer } from "../remote/api.testing";
import { fakeSimctl } from "../simctl.testing";
import { type TestContext, testContext } from "../testing";
import { fakeViewer } from "../viewer/launch.testing";
import type { RunnerWait } from "../viewer/reconnect";
import type { WardenSessionInput, WardenSessionResult } from "../viewer/warden-session";
import { createViewCommand, viewCommand } from "./view";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

function context(argv: string[]): TestContext {
	const ctx = testContext(argv);
	ctxs.push(ctx);
	ctx.env.WARDEN_SESSION_ID = "me";
	return ctx;
}

const HOST_DEVICE: HostDeviceResource = {
	kind: "host-device",
	host: "mac",
	remoteLeaseId: "R1",
	platform: "ios",
	id: "UDID-1",
	name: "iPhone 16",
};

describe("warden view", () => {
	test("no device lease anywhere: exit 1 with how to claim one", async () => {
		const ctx = context([]);
		expect(await viewCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("warden claim ios|android");
	});

	test("an id that is not a device lease: exit 1 naming it", async () => {
		const ctx = context(["L-nope"]);
		expect(await viewCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain("L-nope is not a device lease");
	});

	test("another terminal's host lease: exit 1 listing it with warden view <leaseId>", async () => {
		const ctx = context([]);
		const lease = ctx.db.insertLease(
			{ resource: HOST_DEVICE, owner: { kind: "agent", sessionId: "other", cwd: ctx.cwd }, ttlMs: 60_000 },
			ctx.now()
		);
		expect(await viewCommand.run(ctx)).toBe(1);
		const err = ctx.stderr.join("\n");
		expect(err).toContain(lease.id);
		expect(err).toContain("warden view <leaseId>");
	});
});

/** `--json` of a long-running command: the whole document is stdout's first line. */
function firstLineDoc(ctx: TestContext): unknown {
	return JSON.parse(ctx.stdout.join("\n").split("\n")[0] ?? "");
}

type PageCall = { leaseId: string; watch: boolean };

type Live = "connect" | "fallback" | "no-viewer" | "crash" | "superseded" | "full" | "keep" | "shutdown";

/** `connect` closes without an answer (Ctrl-C, a viewer without the prompt); `keep` / `shutdown` answer the prompt. */
function harness(argv: string[], live: Live, fresh = false) {
	const ctx = context(argv);
	putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
	const lease = ctx.db.insertLease(
		{ resource: HOST_DEVICE, owner: { kind: "agent", sessionId: "me", cwd: ctx.cwd }, ttlMs: 60_000 },
		ctx.now()
	);
	const pages: PageCall[] = [];
	const runs: WardenSessionInput[] = [];
	const released: string[] = [];
	const shutdowns: boolean[] = [];
	const cmd = createViewCommand({
		config: async () => undefined,
		release: async (c, l, o) => {
			released.push(l.id);
			shutdowns.push(o?.shutdown === true);
			c.store().deleteLeases([l.id]);
			return `released ${l.id} here and ${l.resource.remoteLeaseId} on ${l.resource.host}`;
		},
		page: async (_c, l, o) => {
			pages.push({ leaseId: l.id, watch: o.watch });
			return 0;
		},
		live: {
			ensure: async () =>
				live === "no-viewer"
					? { success: false, error: "no viewer for linux" }
					: { success: true, data: { path: "/viewer", fresh } },
			self: () => ["warden"],
			run: async (_c, input) => {
				runs.push(input);
				if (live === "fallback") return { kind: "fallback", reason: "no direct path to mac in 5 s", phases: {} };
				if (live === "full") return { kind: "refused", reason: "5 viewers are already watching", phases: {} };
				if (live === "crash") return { kind: "viewer_failed", reason: "the viewer exited with code 1", phases: {} };
				input.onConnected?.({ connected: 900 });
				if (live === "superseded") return { kind: "superseded", phases: { connected: 900 } };
				const choice = live === "keep" || live === "shutdown" ? { choice: live } : {};
				return { kind: "closed", ...choice, phases: { connected: 900 } };
			},
		},
	});
	return { ctx, lease, pages, runs, released, shutdowns, cmd };
}

describe("warden view: live", () => {
	test("a host lease streams over ssh with the warden first line; closing the window releases it here and on the host", async () => {
		const h = harness(["--json"], "connect");
		expect(await h.cmd.run(h.ctx)).toBe(0);
		const [run] = h.runs;
		expect(run?.firstLine).toMatchObject({ kind: "warden", deviceId: "UDID-1", platform: "ios", scope: "drive" });
		expect(run?.firstLine.iceServers).toEqual([{ urls: ["stun:stun.cloudflare.com:3478"] }]);
		expect(run?.streamArgv.slice(-5)).toEqual(["__device-stream", "--lease", "R1", "--ice", "auto"]);
		expect(run?.streamArgv[0]).toBe("ssh");
		expect(firstLineDoc(h.ctx)).toMatchObject({ leaseId: h.lease.id, host: "mac", mode: "stream" });
		expect(h.pages).toEqual([]);
		expect(h.released).toEqual([h.lease.id]);
		expect(h.ctx.db.getLease(h.lease.id)).toBeUndefined();
		expect(h.ctx.stderr.join("\n")).toContain(`released ${h.lease.id} here and R1 on mac`);
	});

	test("a viewer crash is not a close: exit 1, the lease is kept", async () => {
		const h = harness([], "crash");
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.released).toEqual([]);
		expect(h.ctx.db.getLease(h.lease.id)).toBeDefined();
		expect(h.ctx.stderr.join("\n")).toContain(`the viewer exited with code 1; lease ${h.lease.id} is kept`);
	});

	test("a device with no room for another viewer: exit 1 saying so, no page, the lease is kept", async () => {
		const h = harness([], "full");
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.pages).toEqual([]);
		expect(h.released).toEqual([]);
		expect(h.ctx.stderr.join("\n")).toContain(`5 viewers are already watching; lease ${h.lease.id} is kept`);
	});

	test("a view another warden view took over exits 0 and keeps the lease", async () => {
		const h = harness([], "superseded");
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.released).toEqual([]);
		expect(h.ctx.db.getLease(h.lease.id)).toBeDefined();
		expect(h.ctx.stderr.join("\n")).toContain(
			`another warden view opened iPhone 16; this one closed and lease ${h.lease.id} is kept`
		);
	});

	test("--no-shutdown releases the host lease but asks no shutdown, and says so", async () => {
		const h = harness(["--no-shutdown"], "connect");
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.released).toEqual([h.lease.id]);
		expect(h.shutdowns).toEqual([false]);
		expect(h.ctx.stdout.join("\n")).toContain("that releases the lease and leaves the device running; --keep keeps it");
	});

	test("--keep keeps the host lease, and says so", async () => {
		const h = harness(["--keep"], "connect");
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.released).toEqual([]);
		expect(h.shutdowns).toEqual([]);
		expect(h.ctx.db.getLease(h.lease.id)).toBeDefined();
		expect(h.ctx.stdout.join("\n")).toContain("the lease is kept");
		expect(h.ctx.stderr.join("\n")).toContain(`lease ${h.lease.id} is kept`);
	});

	test("the hint says what Ctrl-C does; the screenshot page (--browser) releases too", async () => {
		const live = harness([], "connect");
		expect(await live.cmd.run(live.ctx)).toBe(0);
		expect(live.ctx.stdout.join("\n")).toContain(
			"that releases the lease and shuts the device down on the host; --no-shutdown leaves it running, --keep keeps both"
		);
		expect(live.shutdowns).toEqual([true]);

		const browser = harness(["--browser"], "connect");
		expect(await browser.cmd.run(browser.ctx)).toBe(0);
		expect(browser.released).toEqual([browser.lease.id]);
	});

	test("another terminal's host lease viewed by id is never released", async () => {
		const h = harness([], "connect");
		const other = h.ctx.db.insertLease(
			{
				resource: { ...HOST_DEVICE, remoteLeaseId: "R2", id: "UDID-2" },
				owner: { kind: "agent", sessionId: "other", cwd: h.ctx.cwd },
				ttlMs: 60_000,
			},
			h.ctx.now()
		);
		h.ctx.argv = [other.id];
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.released).toEqual([]);
		expect(h.ctx.db.getLease(other.id)).toBeDefined();
	});

	test("a viewer downloaded just now gets 15 s to connect; an installed one the default 5 s", async () => {
		const fresh = harness([], "connect", true);
		expect(await fresh.cmd.run(fresh.ctx)).toBe(0);
		expect(fresh.runs[0]?.connectTimeoutMs).toBe(15_000);
		const installed = harness([], "connect");
		expect(await installed.cmd.run(installed.ctx)).toBe(0);
		expect(installed.runs[0]?.connectTimeoutMs).toBeUndefined();
	});

	test("--watch is a view-scope window and a --watch stream; --ice lan has no servers", async () => {
		const h = harness(["--watch", "--ice", "lan"], "connect");
		expect(await h.cmd.run(h.ctx)).toBe(0);
		const [run] = h.runs;
		expect(run?.firstLine).toMatchObject({ scope: "view", iceServers: [] });
		expect(run?.streamArgv.slice(-3)).toEqual(["--ice", "lan", "--watch"]);
	});

	test("BYO TURN servers reach the stream over stdin, never argv", async () => {
		const h = harness([], "connect");
		h.ctx.env.WARDEN_STREAM_ICE_SERVERS = '[{"urls":"turn:t:3478","username":"u","credential":"hunter2"}]';
		expect(await h.cmd.run(h.ctx)).toBe(0);
		const [run] = h.runs;
		expect(run?.streamArgv).toContain("--ice-servers-stdin");
		expect(run?.streamArgv.join(" ")).not.toContain("hunter2");
		expect(run?.configLine).toContain("hunter2");
	});

	test("--ice-servers is the BYO TURN flag: it wins over the env, and a bad value names the flag, not the value", async () => {
		const h = harness(["--ice-servers", '[{"urls":"turn:flag:3478","username":"u","credential":"s3cret"}]'], "connect");
		h.ctx.env.WARDEN_STREAM_ICE_SERVERS = '[{"urls":"turn:env:3478"}]';
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.runs[0]?.configLine).toContain("turn:flag:3478");
		expect(h.runs[0]?.streamArgv.join(" ")).not.toContain("s3cret");

		const bad = harness(["--ice-servers", "{not json s3cret"], "connect");
		expect(await bad.cmd.run(bad.ctx)).toBe(1);
		expect(bad.ctx.stderr.join("")).toContain("--ice-servers");
		expect(bad.ctx.stderr.join("")).not.toContain("s3cret");
		expect(bad.runs).toEqual([]);
	});

	test("no connection: exit 1 with why, what it tried and how to get the page; no browser opens, the lease is kept", async () => {
		const h = harness([], "fallback");
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.ctx.stderr.join("\n")).toContain(
			`no direct path to mac in 5 s (tried: LAN, tailnet and Cloudflare STUN); lease ${h.lease.id} is kept. Screenshots in a browser instead: warden view ${h.lease.id} --browser`
		);
		expect(h.pages).toEqual([]);
		expect(h.released).toEqual([]);
	});

	test("the suggested --browser command repeats the flags that decide input and release", async () => {
		const h = harness(["--keep", "--watch", "--no-shutdown"], "fallback");
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.ctx.stderr.join("\n")).toContain(`warden view ${h.lease.id} --browser --watch --keep --no-shutdown`);
	});

	test("no viewer here: exit 1 saying so, no path was tried; only --browser opens the page", async () => {
		const a = harness([], "no-viewer");
		expect(await a.cmd.run(a.ctx)).toBe(1);
		const stderr = a.ctx.stderr.join("\n");
		expect(stderr).toContain("no desktop viewer here (no viewer for linux)");
		expect(stderr).toContain("--browser");
		expect(stderr).not.toContain("tried:");
		expect(a.pages).toEqual([]);
		const b = harness(["--browser"], "connect");
		expect(await b.cmd.run(b.ctx)).toBe(0);
		expect(b.runs).toEqual([]);
		expect(b.pages).toEqual([{ leaseId: b.lease.id, watch: false }]);
	});

	test("a local lease: the stream is told which lease warden view picked; a host lease's is not", async () => {
		const h = harness([], "connect");
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.runs[0]?.streamEnv).toBeUndefined();

		const l = harness([], "connect");
		const local = l.ctx.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "SIM-1", name: "warden-iphone-1" },
				owner: { kind: "user", pid: process.pid, cwd: l.ctx.cwd },
				ttlMs: 60_000,
			},
			l.ctx.now()
		);
		l.ctx.argv = [local.id];
		expect(await l.cmd.run(l.ctx)).toBe(0);
		expect(l.runs[0]?.streamArgv).toEqual(["warden", "__device-stream", "--lease", local.id, "--ice", "auto"]);
		expect(l.runs[0]?.streamEnv).toEqual({ WARDEN_VIEW_LEASE: local.id });
		// a lease on this Mac is kept when the view closes
		expect(l.released).toEqual([]);
		expect(l.ctx.db.getLease(local.id)).toBeDefined();
	});

	test("--ice turn is refused while logged out: it needs warden login (warden cloud)", async () => {
		const h = harness(["--ice", "turn"], "connect");
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.ctx.stderr.join("\n")).toContain("warden cloud");
		expect(h.ctx.stderr.join("\n")).toContain("warden login");
		expect(h.runs).toEqual([]);
	});
});

describe("warden view: relayed host (host add --cloud)", () => {
	test("__device-stream rides __relay-dial (signalling only), never ssh; the media is WebRTC", async () => {
		const h = harness([], "connect");
		putHost(h.ctx.db, {
			name: "mac",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "https://api.test", hostId: "h1", account: "work" },
			addedAt: 1,
		});
		expect(await h.cmd.run(h.ctx)).toBe(0);
		const argv = h.runs[0]?.streamArgv ?? [];
		expect(argv).not.toContain("ssh");
		expect(argv.slice(argv.indexOf("__relay-dial"), argv.indexOf("--") + 1)).toEqual([
			"__relay-dial",
			"--api",
			"https://api.test",
			"--host-id",
			"h1",
			"--name",
			"mac",
			"--account",
			"work",
			"--",
		]);
		expect(argv.slice(-5)).toEqual(["__device-stream", "--lease", "R1", "--ice", "auto"]);
	});
});

describe("warden view: warden cloud TURN", () => {
	function loggedIn(argv: string[], live: "connect" | "fallback" = "connect") {
		const h = harness(argv, live);
		const server = fakeServer();
		h.ctx.fetch = server.fetch;
		h.ctx.env = { ...h.ctx.env, WARDEN_API_URL: "https://api.test", WARDEN_TOKEN: server.token };
		return { ...h, server };
	}

	test("--ice turn logged in: relay only; the cloud's servers reach the viewer and the stream on stdin, never argv or stdout", async () => {
		const h = loggedIn(["--ice", "turn", "--json"]);
		expect(await h.cmd.run(h.ctx)).toBe(0);
		const [run] = h.runs;
		expect(run?.streamArgv.slice(-6)).toEqual([
			"__device-stream",
			"--lease",
			"R1",
			"--ice",
			"turn",
			"--ice-servers-stdin",
		]);
		expect(run?.streamArgv.join(" ")).not.toContain(FAKE_TURN_CREDENTIAL);
		expect(JSON.parse(run?.configLine ?? "{}")).toEqual({ t: "config", iceServers: FAKE_RTC_ICE.iceServers });
		expect(run?.firstLine.iceServers).toEqual([
			{ urls: ["stun:stun.cloudflare.com:3478"] },
			...FAKE_RTC_ICE.iceServers,
		]);
		expect(h.ctx.stdout.join("") + h.ctx.stderr.join("")).not.toContain(FAKE_TURN_CREDENTIAL);
		expect(h.server.calls.filter((c) => c.path === "/v1/rtc/ice")).toHaveLength(1);
	});

	test("WARDEN_STREAM_ICE=turn works the same; a 503 is an error that names the reason", async () => {
		const h = loggedIn([]);
		h.ctx.env.WARDEN_STREAM_ICE = "turn";
		h.server.rtcIce = {
			status: 503,
			body: { success: false, error: "TURN is not configured", code: "RTC_UNAVAILABLE" },
		};
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.ctx.stderr.join("\n")).toContain("TURN is not configured");
		expect(h.runs).toEqual([]);
	});

	test("auto logged in adds the cloud's TURN; the fallback names it", async () => {
		const h = loggedIn([], "fallback");
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.runs[0]?.configLine).toContain("turn:turn.cloudflare.com");
		expect(h.ctx.stderr.join("\n")).toContain("tried: LAN, tailnet, STUN and warden cloud TURN");
		expect(h.ctx.stderr.join("\n")).not.toContain(FAKE_TURN_CREDENTIAL);
	});

	test("--ice turn's fallback says only the relay was tried", async () => {
		const h = loggedIn(["--ice", "turn"], "fallback");
		expect(await h.cmd.run(h.ctx)).toBe(1);
		const stderr = h.ctx.stderr.join("\n");
		expect(stderr).toContain("tried: warden cloud TURN relay only");
		expect(stderr).not.toContain("LAN, tailnet");
	});

	test("auto logged in with an API that has no /v1/rtc/ice streams with STUN alone, silently", async () => {
		const h = loggedIn([]);
		h.server.rtcIce = { status: 404, body: { success: false, error: "no route", code: "NOT_FOUND" } };
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.runs[0]?.configLine).toBeUndefined();
		expect(h.runs[0]?.firstLine.iceServers).toEqual([{ urls: ["stun:stun.cloudflare.com:3478"] }]);
	});

	function tailscaleOnly(argv: string[], live: "connect" | "fallback" = "connect") {
		const h = loggedIn(argv, live);
		putHost(h.ctx.db, {
			name: "mac",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "https://api.test", hostId: "h1", network: "tailnet" },
			addedAt: 1,
		});
		return h;
	}

	test("a Tailscale-only runner streams with no ICE servers and no warden cloud call, whatever the env asks", async () => {
		const h = tailscaleOnly([], "fallback");
		h.ctx.env.WARDEN_STREAM_ICE = "turn";
		h.ctx.env.WARDEN_STREAM_ICE_SERVERS = '[{"urls":"turn:turn.test","username":"u","credential":"c"}]';
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.runs[0]?.streamArgv.slice(-5)).toEqual(["__device-stream", "--lease", "R1", "--ice", "lan"]);
		expect(h.runs[0]?.configLine).toBeUndefined();
		expect(h.runs[0]?.firstLine.iceServers ?? []).toEqual([]);
		expect(h.server.calls.filter((c) => c.path === "/v1/rtc/ice")).toEqual([]);
		expect(h.ctx.stderr.join("\n")).toContain("tried: your tailnet only");
	});

	test("--ice turn on a Tailscale-only runner is refused before anything streams", async () => {
		const h = tailscaleOnly(["--ice", "turn"]);
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.ctx.stderr.join("\n")).toContain("only streams over your tailnet");
		expect(h.runs).toEqual([]);
		expect(h.server.calls).toEqual([]);
	});

	test("--ice lan logged in makes no warden cloud call", async () => {
		const h = loggedIn(["--ice", "lan"]);
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.server.calls.filter((c) => c.path === "/v1/rtc/ice")).toEqual([]);
	});
});

describe("warden view: reconnect after the relay drops", () => {
	const DROPPED: WardenSessionResult = {
		kind: "fallback",
		reason: "the stream on mac ended (exit 255: relay[closed]: the relay is restarting (1012))",
		relay: "closed",
		phases: { connected: 900 },
	};
	const CLOSED: WardenSessionResult = { kind: "closed", choice: "keep", phases: { connected: 900 } };

	/** One session result per run, in order; `wait` = what waiting for the runner comes to. */
	function dropping(argv: string[], results: WardenSessionResult[], wait: RunnerWait = "back") {
		const ctx = context(argv);
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
		const lease = ctx.db.insertLease(
			{ resource: HOST_DEVICE, owner: { kind: "agent", sessionId: "me", cwd: ctx.cwd }, ttlMs: 60_000 },
			ctx.now()
		);
		const runs: WardenSessionInput[] = [];
		const pages: string[] = [];
		const released: string[] = [];
		let waits = 0;
		const cmd = createViewCommand({
			config: async () => undefined,
			release: async (_c, l) => {
				released.push(l.id);
				return `released ${l.id}`;
			},
			page: async (_c, l) => {
				pages.push(l.id);
				return 0;
			},
			live: {
				ensure: async () => ({ success: true, data: { path: "/viewer", fresh: false } }),
				waitForRunner: async () => {
					waits++;
					return wait;
				},
				run: async (_c, input) => {
					const result = results[Math.min(runs.length, results.length - 1)] ?? CLOSED;
					runs.push(input);
					if (result.phases.connected !== undefined) input.onConnected?.(result.phases);
					return result;
				},
			},
		});
		return { ctx, lease, runs, pages, released, cmd, waits: () => waits };
	}

	test("a live view reopens once the runner is back: no page, one JSON document, the lease kept", async () => {
		const h = dropping(["--json"], [DROPPED, CLOSED]);
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.runs).toHaveLength(2);
		expect(h.pages).toEqual([]);
		expect(h.released).toEqual([]);
		expect(h.ctx.stdout.join("\n").trim().split("\n")).toHaveLength(1);
		expect(h.ctx.stderr.join("\n")).toContain("reconnecting");
	});

	test("a runner that stays away: exit 1, no browser opens, the lease is kept", async () => {
		const h = dropping([], [DROPPED], "gave_up");
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.runs).toHaveLength(1);
		expect(h.pages).toEqual([]);
		expect(h.released).toEqual([]);
	});

	test("Ctrl-C while waiting ends the view as it does while live; a lease that ends is exit 11", async () => {
		const stopped = dropping([], [DROPPED], "stopped");
		expect(await stopped.cmd.run(stopped.ctx)).toBe(0);
		expect(stopped.pages).toEqual([]);
		expect(stopped.released).toEqual([stopped.lease.id]);
		const gone = dropping([], [DROPPED], "lease_gone");
		expect(await gone.cmd.run(gone.ctx)).toBe(11);
		expect(gone.pages).toEqual([]);
	});

	test("a stream that never connected, or died for another reason, is not retried", async () => {
		for (const result of [
			{ ...DROPPED, phases: {} },
			{ kind: "fallback", reason: "the stream on mac ended (exit 1)", phases: { connected: 900 } },
			{ ...DROPPED, relay: "session" },
		] satisfies WardenSessionResult[]) {
			const h = dropping([], [result]);
			expect(await h.cmd.run(h.ctx)).toBe(1);
			expect(h.waits()).toBe(0);
			expect(h.pages).toEqual([]);
			expect(h.released).toEqual([]);
		}
	});

	test("a reopened stream that keeps failing to connect gives up after a few tries", async () => {
		const h = dropping([], [DROPPED, { ...DROPPED, phases: {} }]);
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.runs).toHaveLength(4);
		expect(h.pages).toEqual([]);
		expect(h.released).toEqual([]);
	});

	test("the reopened stream gets fresh TURN servers: the first ones last 10 minutes", async () => {
		const h = dropping([], [DROPPED, CLOSED]);
		const server = fakeServer();
		h.ctx.fetch = server.fetch;
		h.ctx.env = { ...h.ctx.env, WARDEN_API_URL: "https://api.test", WARDEN_TOKEN: server.token };
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(server.calls.filter((c) => c.path === "/v1/rtc/ice")).toHaveLength(2);
		expect(h.runs[1]?.configLine).toContain("turn:turn.cloudflare.com");
	});
});

function setup(argv: string[], opts: { leases?: number; env?: Record<string, string> } = {}) {
	const server = fakeServer();
	const viewer = fakeViewer();
	const c = testContext(argv, { fetch: server.fetch, sleep: () => new Promise(() => undefined), spawn: viewer.spawn });
	ctxs.push(c);
	c.env = {
		...c.env,
		WARDEN_API_URL: "https://api.test",
		WARDEN_TOKEN: server.token,
		WARDEN_SESSION_ID: "me",
		WARDEN_VIEWER_PATH: "/dev/warden-viewer",
		...opts.env,
	};
	for (let n = 1; n <= (opts.leases ?? 1); n++) {
		server.devices.set(`rd${n}`, {
			id: `rd${n}`,
			platform: "ios",
			status: "ready",
			deviceModel: "iphone-17",
			idleTimeoutS: 300,
			startedAt: "2026-10-28T00:00:00.000Z",
		});
		c.db.insertLease(
			{
				resource: { kind: "remote-device", platform: "ios", id: `rd${n}`, name: "iphone-17" },
				owner: { kind: "agent", sessionId: "me", cwd: "/" },
				ttlMs: 60_000,
			},
			c.now()
		);
	}
	return { c, server, viewer };
}

describe("warden view: hosted (provider kind)", () => {
	test("opens the only remote lease as drive, returns the viewer's exit code, --json summary", async () => {
		const { c, server, viewer } = setup(["--json"]);
		viewer.exit(3);
		expect(await viewCommand.run(c)).toBe(3);
		expect(viewer.spawns[0]?.cmd).toEqual(["/dev/warden-viewer"]);
		expect(server.viewerTokens[0]?.scope).toBe("drive");
		const [lease] = c.db.listLeases();
		expect(firstLineDoc(c)).toEqual({
			leaseId: lease?.id,
			remoteId: "rd1",
			scope: "drive",
			detached: false,
			exitCode: 3,
		});
	});

	test("--watch is the view scope", async () => {
		const { c, server, viewer } = setup(["--watch"]);
		viewer.exit(0);
		expect(await viewCommand.run(c)).toBe(0);
		expect(server.viewerTokens[0]?.scope).toBe("view");
	});

	test("--detach --json adds the pid and returns while the viewer runs", async () => {
		const { c, server, viewer } = setup(["--detach", "--json"]);
		expect(await viewCommand.run(c)).toBe(0);
		expect(server.viewerTokens[0]).toMatchObject({ scope: "drive", ttlS: 1800 });
		expect(viewer.stdinClosed()).toBe(true);
		expect(JSON.parse(c.stdout.join("\n"))).toMatchObject({ detached: true, exitCode: 0, pid: 4242 });
	});

	test("a viewer error event is reported on stderr", async () => {
		const { c, viewer } = setup([]);
		viewer.say({ event: "error", message: "webrtc unavailable" });
		viewer.exit(1);
		expect(await viewCommand.run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("webrtc unavailable");
	});

	test("closing with Shut down stops the hosted device and releases the lease", async () => {
		const { c, server, viewer } = setup(["--json"]);
		viewer.say({ event: "close", release: true });
		viewer.exit(0);
		expect(await viewCommand.run(c)).toBe(0);
		expect(server.devices.get("rd1")?.status).toBe("stopped");
		expect(c.db.listLeases()).toEqual([]);
		expect(JSON.parse(c.stdout.join("\n"))).toMatchObject({ released: true, remoteStopped: ["rd1"] });
	});

	test("closing with Keep running leaves the device and the lease", async () => {
		const { c, server, viewer } = setup([]);
		viewer.say({ event: "close", release: false });
		viewer.exit(0);
		expect(await viewCommand.run(c)).toBe(0);
		expect(server.devices.get("rd1")?.status).toBe("ready");
		expect(c.db.listLeases()).toHaveLength(1);
	});

	test("Ctrl+C stops the hosted device and releases the lease", async () => {
		const { c, server, viewer } = setup([]);
		const run = viewCommand.run(c);
		await Bun.sleep(5);
		process.emit("SIGINT");
		viewer.exit(0);
		expect(await run).toBe(0);
		expect(server.devices.get("rd1")?.status).toBe("stopped");
		expect(c.db.listLeases()).toEqual([]);
	});

	test("--detach never releases", async () => {
		const { c, server } = setup(["--detach"]);
		expect(await viewCommand.run(c)).toBe(0);
		expect(server.devices.get("rd1")?.status).toBe("ready");
		expect(c.db.listLeases()).toHaveLength(1);
	});

	test("no lease at all → hint to claim one", async () => {
		const { c, viewer } = setup([], { leases: 0 });
		expect(await viewCommand.run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("warden claim ios|android");
		expect(viewer.spawns).toEqual([]);
	});

	test("several remote leases → listed; naming one works", async () => {
		const { c, viewer } = setup([], { leases: 2 });
		expect(await viewCommand.run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("2 remote device leases");
		c.stderr.length = 0;
		c.argv = ["rd2"];
		viewer.exit(0);
		expect(await viewCommand.run(c)).toBe(0);
		expect(viewer.stdin[0]?.deviceId).toBe("rd2");
	});

	test("without a build for this OS (and no override) it says so and starts nothing", async () => {
		const { c, viewer } = setup([], { env: { WARDEN_VIEWER_PATH: "" } });
		c.os = "freebsd";
		expect(await viewCommand.run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("the Warden desktop app isn't available on freebsd");
		expect(viewer.spawns).toEqual([]);
	});
});

describe("warden view: picks the session kind by lease", () => {
	test("a bare view with an own hosted lease and an own host lease opens the hosted one", async () => {
		const { c, server, viewer } = setup([]);
		putHost(c.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
		c.db.insertLease(
			{ resource: HOST_DEVICE, owner: { kind: "agent", sessionId: "me", cwd: "/" }, ttlMs: 60_000 },
			c.now()
		);
		viewer.exit(0);
		expect(await viewCommand.run(c)).toBe(0);
		expect(server.viewerTokens[0]?.scope).toBe("drive");
		expect(viewer.stdin[0]?.deviceId).toBe("rd1");
	});

	test("--browser and --ice are refused for a hosted device", async () => {
		for (const flags of [["--browser"], ["--ice", "lan"], ["--ice-servers", "[]"]]) {
			const { c, viewer } = setup(flags);
			expect(await viewCommand.run(c)).toBe(1);
			expect(c.stderr.join("\n")).toContain("is for local and host leases");
			expect(viewer.spawns).toEqual([]);
		}
	});

	test("--detach is refused for a host lease", async () => {
		const h = harness(["--detach"], "connect");
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.ctx.stderr.join("\n")).toContain("--detach is for hosted devices");
		expect(h.runs).toEqual([]);
	});
});

describe("warden view --release: a lease on this Mac", () => {
	function local(argv: string[], live: "connect" | "superseded" | "crash") {
		const h = harness(argv, live);
		const lease = h.ctx.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "UDID-L", name: "iPhone 17" },
				owner: { kind: "agent", sessionId: "me", cwd: h.ctx.cwd },
				ttlMs: 60_000,
			},
			h.ctx.now()
		);
		h.ctx.argv = [lease.id, ...argv];
		return { ...h, local: lease };
	}

	test("closing the window releases it and says so", async () => {
		const h = local(["--release"], "connect");
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.ctx.db.getLease(h.local.id)).toBeUndefined();
		expect(h.ctx.stdout.join("\n")).toContain("that releases the lease");
		expect(h.ctx.stderr.join("\n")).toContain(`released ${h.local.id}`);
	});

	test("closing stops the device's perf session, as warden release does", async () => {
		const h = local(["--release"], "connect");
		mkdirSync(uiDir(h.ctx, "UDID-L"), { recursive: true });
		writeFileSync(join(uiDir(h.ctx, "UDID-L"), "state.json"), JSON.stringify({ perf: { sessionId: "perf-gone" } }));
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.ctx.db.getLease(h.local.id)).toBeUndefined();
		expect(h.ctx.stderr.join("\n")).toContain("perf session perf-gone");
	});

	test("the note says the device is left running only when WARDEN_RECLAIM leaves it so", async () => {
		const kept = local(["--release"], "connect");
		expect(await kept.cmd.run(kept.ctx)).toBe(0);
		expect(kept.ctx.stderr.join("\n")).toContain("iPhone 17 left running");
		const erased = local(["--release"], "connect");
		erased.ctx.env.WARDEN_RECLAIM = "erase";
		expect(await erased.cmd.run(erased.ctx)).toBe(0);
		const err = erased.ctx.stderr.join("\n");
		expect(err).not.toContain("left running");
		expect(err).toContain("WARDEN_RECLAIM=erase");
	});

	test("without --release it is kept, as before", async () => {
		const h = local([], "connect");
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.ctx.db.getLease(h.local.id)).toBeDefined();
	});

	test("another view taking over, or a viewer crash, keeps it", async () => {
		for (const live of ["superseded", "crash"] as const) {
			const h = local(["--release"], live);
			await h.cmd.run(h.ctx);
			expect(h.ctx.db.getLease(h.local.id)).toBeDefined();
		}
	});

	test("another owner's lease is never released, even with --release", async () => {
		const h = local(["--release"], "connect");
		const other = h.ctx.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "UDID-O", name: "iPhone 17" },
				owner: { kind: "agent", sessionId: "other", cwd: h.ctx.cwd },
				ttlMs: 60_000,
			},
			h.ctx.now()
		);
		h.ctx.argv = [other.id, "--release"];
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.ctx.db.getLease(other.id)).toBeDefined();
	});
});

describe("warden view: the close prompt's answer, the same for a lease here and a host's", () => {
	const ME: Owner = { kind: "agent", sessionId: "me", cwd: "/" };
	const OTHER: Owner = { kind: "agent", sessionId: "other", cwd: "/" };

	function local(argv: string[], live: Live, opts: { owner?: Owner; booted?: boolean } = {}) {
		const h = harness(argv, live);
		const calls: string[][] = [];
		h.ctx.exec = fakeSimctl([], calls);
		const lease = h.ctx.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "UDID-L", name: "iPhone 17" },
				owner: opts.owner ?? ME,
				ttlMs: 60_000,
				bootedByOwner: opts.booted ?? true,
			},
			h.ctx.now()
		);
		h.ctx.argv = [lease.id, ...argv];
		const shutdowns = () => calls.filter((c) => c.join(" ").includes("simctl shutdown"));
		return { ...h, local: lease, simShutdowns: shutdowns };
	}

	test("Keep running leaves the lease and the device, whatever the flags release", async () => {
		const host = harness([], "keep");
		expect(await host.cmd.run(host.ctx)).toBe(0);
		expect(host.released).toEqual([]);
		expect(host.ctx.db.getLease(host.lease.id)).toBeDefined();
		expect(host.ctx.stderr.join("\n")).toContain(`lease ${host.lease.id} is kept`);

		for (const argv of [[], ["--release"]]) {
			const here = local(argv, "keep");
			expect(await here.cmd.run(here.ctx)).toBe(0);
			expect(here.ctx.db.getLease(here.local.id)).toBeDefined();
			expect(here.simShutdowns()).toEqual([]);
			expect(here.ctx.stderr.join("\n")).toContain(`lease ${here.local.id} is kept`);
		}
	});

	test("Shut down stops a host's device and releases its lease, over --keep and --no-shutdown", async () => {
		for (const argv of [[], ["--keep"], ["--no-shutdown"]]) {
			const h = harness(argv, "shutdown");
			expect(await h.cmd.run(h.ctx)).toBe(0);
			expect(h.released).toEqual([h.lease.id]);
			expect(h.shutdowns).toEqual([true]);
			expect(h.ctx.stderr.join("\n")).not.toContain("is kept");
		}
	});

	test("Shut down stops a device on this Mac and releases its lease", async () => {
		const h = local([], "shutdown");
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.simShutdowns()).toHaveLength(1);
		expect(h.ctx.db.getLease(h.local.id)).toBeUndefined();
		expect(h.ctx.stderr.join("\n")).toContain(`released ${h.local.id}; shut down iPhone 17`);
	});

	test("Shut down of a sim warden created says it was deleted too", async () => {
		const h = local([], "shutdown");
		h.ctx.db.recordDevice({ platform: "ios", id: "UDID-L", name: "iPhone 17" }, 0);
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.ctx.stderr.join("\n")).toContain("shut down iPhone 17 and deleted it (ephemeral)");
	});

	test("Shut down on a lease another session holds does the same: the person at the window asked for it", async () => {
		const h = local([], "shutdown", { owner: OTHER });
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.simShutdowns()).toHaveLength(1);
		expect(h.ctx.db.getLease(h.local.id)).toBeUndefined();
	});

	test("Shut down never stops a sim that was already running when leased: released, and it says why", async () => {
		const h = local([], "shutdown", { booted: false });
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.simShutdowns()).toEqual([]);
		expect(h.ctx.db.getLease(h.local.id)).toBeUndefined();
		expect(h.ctx.stderr.join("\n")).toContain("it was already running when leased");
	});
});
