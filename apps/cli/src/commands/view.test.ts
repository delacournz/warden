import { afterEach, describe, expect, test } from "bun:test";
import { putHost } from "@delacour/warden-core/hosts/registry";
import type { HostDeviceResource } from "@delacour/warden-core/types";
import { type TestContext, testContext } from "../testing";
import type { WardenSessionInput } from "../viewer/warden-session";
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

type PageCall = { leaseId: string; watch: boolean; reason?: string };

function harness(argv: string[], live: "connect" | "fallback" | "no-viewer" | "crash" | "superseded", fresh = false) {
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
			pages.push({ leaseId: l.id, watch: o.watch, ...(o.reason ? { reason: o.reason } : {}) });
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
				if (live === "crash") return { kind: "viewer_failed", reason: "the viewer exited with code 1", phases: {} };
				input.onConnected?.({ connected: 900 });
				if (live === "superseded") return { kind: "superseded", phases: { connected: 900 } };
				return { kind: "closed", phases: { connected: 900 } };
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
		expect(JSON.parse(h.ctx.stdout.join(""))).toMatchObject({ leaseId: h.lease.id, host: "mac", mode: "stream" });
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

	test("the hint says closing releases it; the screenshot page releases too (after a fallback or --browser)", async () => {
		const live = harness([], "connect");
		expect(await live.cmd.run(live.ctx)).toBe(0);
		expect(live.ctx.stdout.join("\n")).toContain(
			"that releases the lease and shuts the device down on the host; --no-shutdown leaves it running, --keep keeps both"
		);
		expect(live.shutdowns).toEqual([true]);

		const fallback = harness([], "fallback");
		expect(await fallback.cmd.run(fallback.ctx)).toBe(0);
		expect(fallback.released).toEqual([fallback.lease.id]);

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

	test("no connection: says why and what it tried, then the screenshot page with the reason", async () => {
		const h = harness([], "fallback");
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.ctx.stderr.join("\n")).toContain(
			"no direct path to mac in 5 s (tried: LAN, tailnet and Cloudflare STUN); showing screenshots instead"
		);
		expect(h.pages).toEqual([{ leaseId: h.lease.id, watch: false, reason: "no direct path to mac in 5 s" }]);
	});

	test("no viewer build here falls back too; --browser goes straight to the page", async () => {
		const a = harness([], "no-viewer");
		expect(await a.cmd.run(a.ctx)).toBe(0);
		expect(a.pages[0]?.reason).toContain("no desktop viewer here");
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

	test("--ice turn is refused: it needs warden cloud", async () => {
		const h = harness(["--ice", "turn"], "connect");
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.ctx.stderr.join("\n")).toContain("warden cloud");
		expect(h.runs).toEqual([]);
	});
});
