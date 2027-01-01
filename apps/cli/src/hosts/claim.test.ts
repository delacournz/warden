import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import type { ExecResult } from "@delacour/warden-core/exec";
import { type HostRecord, putHost } from "@delacour/warden-core/hosts/registry";
import type { Owner } from "@delacour/warden-core/types";
import { uiDir } from "../agent-ui/paths";
import { readState, updateState } from "../agent-ui/state";
import { releaseExpiredElsewhere } from "../far-release";
import { INTERRUPTED } from "../lease-session";
import { type TestContext, testContext } from "../testing";
import { claimOnHost, heartbeatHostLeases, hostClaimArgs, hostLeases, releaseHostLeases, remoteTtl } from "./claim";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

type Handler = (remote: string[]) => Partial<ExecResult>;

/** An exec that answers ssh by the remote words after `--` (`claim ios …`), recording each remote argv. */
function hostExec(handler: Handler, remotes: string[][] = []) {
	return async (cmd: readonly string[]): Promise<ExecResult> => {
		const at = cmd.indexOf("--");
		const remote = cmd.slice(at + 1).slice(1);
		remotes.push(remote);
		return { exitCode: 0, stdout: "", stderr: "", ...handler(remote) };
	};
}

const HOST: HostRecord = {
	name: "mac",
	ssh: { user: "me", hostname: "mac.tail" },
	wardenPath: "/Users/me/.local/bin/warden",
	addedAt: 1,
};

const OWNER: Owner = { kind: "agent", sessionId: "s1", cwd: "/repo" };

function context(handler: Handler, remotes: string[][] = [], host: HostRecord = HOST): TestContext {
	const ctx = testContext([], { exec: hostExec(handler, remotes) });
	putHost(ctx.db, host);
	ctxs.push(ctx);
	return ctx;
}

const claimed = (n = 1) =>
	JSON.stringify(
		{
			leases: Array.from({ length: n }, (_, i) => ({
				leaseId: `R${i + 1}`,
				platform: "ios",
				udid: `UDID-${i + 1}`,
				name: `warden-iphone-${i + 1}`,
				action: "reuse",
				ttlMs: 90_000,
			})),
		},
		null,
		2
	);

const input = { host: "mac", platform: "ios" as const, owner: OWNER, ttlMs: 30 * 60_000 };

describe("remoteTtl", () => {
	test("WARDEN_REMOTE_TTL, else 90s", () => {
		expect(remoteTtl({})).toBe("90s");
		expect(remoteTtl({ WARDEN_REMOTE_TTL: "2m" })).toBe("2m");
		expect(remoteTtl({ WARDEN_REMOTE_TTL: " " })).toBe("90s");
	});
});

describe("hostClaimArgs", () => {
	test("passes the allocation flags on as typed; a default count is left out", () => {
		expect(hostClaimArgs({ count: "1" })).toEqual([]);
		expect(
			hostClaimArgs({ profile: "iphone-17", runtime: "26.5", count: "2", max: "4", wait: "5m", priority: "3" })
		).toEqual([
			"--profile",
			"iphone-17",
			"--runtime",
			"26.5",
			"--count",
			"2",
			"--max",
			"4",
			"--wait",
			"5m",
			"--priority",
			"3",
		]);
		expect(hostClaimArgs({ wait: false })).toEqual(["--no-wait"]);
	});
});

describe("claimOnHost", () => {
	test("runs the host's warden claim with a key and a short TTL, then records a host-device lease", async () => {
		const remotes: string[][] = [];
		const ctx = context(() => ({ stdout: claimed() }), remotes);
		const r = await claimOnHost(
			ctx,
			{ ...input, label: "ci", remoteArgs: ["--profile", "iphone"] },
			{ uuid: () => "K1" }
		);
		expect(r.success).toBe(true);
		expect(remotes[0]).toEqual([
			"claim",
			"ios",
			"--json",
			"--idempotency-key",
			"K1",
			"--ttl",
			"90s",
			"--label",
			"ci",
			"--profile",
			"iphone",
		]);
		const [lease] = hostLeases(ctx.db.listLeases());
		expect(lease?.resource).toEqual({
			kind: "host-device",
			host: "mac",
			remoteLeaseId: "R1",
			platform: "ios",
			id: "UDID-1",
			name: "warden-iphone-1",
		});
		expect(lease?.owner).toEqual(OWNER);
		expect(lease?.ttlMs).toBe(30 * 60_000);
		expect(lease?.label).toBe("ci");
		const events = ctx.db.listEvents().map((e) => e.type);
		expect(events).toContain("host_claimed");
	});

	test("the caller's idempotency key is reused, and an unreachable host is retried with it", async () => {
		const remotes: string[][] = [];
		let tries = 0;
		const ctx = context(() => {
			tries++;
			return tries < 3
				? { exitCode: 255, stderr: "ssh: connect to host mac.tail: Operation timed out" }
				: { stdout: claimed() };
		}, remotes);
		const r = await claimOnHost(ctx, { ...input, idempotencyKey: "mine", remoteArgs: [] }, { retryDelayMs: 0 });
		expect(r.success).toBe(true);
		expect(remotes).toHaveLength(3);
		for (const remote of remotes) expect(remote.slice(3, 5)).toEqual(["--idempotency-key", "mine"]);
	});

	test("a repeat claim with the same key hands back the lease already recorded here", async () => {
		const ctx = context(() => ({ stdout: claimed() }));
		const first = await claimOnHost(ctx, { ...input, idempotencyKey: "same", remoteArgs: [] });
		const again = await claimOnHost(ctx, { ...input, idempotencyKey: "same", remoteArgs: [] });
		if (!first.success || !again.success) throw new Error("claim failed");
		expect(again.data.claimed.map((c) => c.lease.id)).toEqual(first.data.claimed.map((c) => c.lease.id));
		expect(hostLeases(ctx.db.listLeases())).toHaveLength(1);
	});

	test("a repeat claim renews the lease it hands back, so one that had expired here is not released there", async () => {
		const remotes: string[][] = [];
		const ctx = context(() => ({ stdout: claimed() }), remotes);
		let now = 1_000_000;
		ctx.now = () => now;
		const repeat = () => claimOnHost(ctx, { ...input, idempotencyKey: "same", remoteArgs: [] });
		const first = await repeat();
		now += input.ttlMs + 1;
		const again = await repeat();
		if (!(first.success && again.success)) throw new Error("claim failed");
		expect(again.data.claimed[0]?.lease.heartbeatAt).toBe(now);
		expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
		expect(remotes.map((r) => r[0])).toEqual(["claim", "claim"]);
		expect(hostLeases(ctx.db.listLeases()).map((l) => l.id)).toEqual(first.data.claimed.map((c) => c.lease.id));
	});

	test("a new claim forgets the app `ui open` left on that device id, not the rest; a repeat claim keeps it", async () => {
		const ctx = context(() => ({ stdout: claimed() }));
		const video = { pid: 1, path: "/v.mp4", startedAt: 1 };
		updateState(ctx, "UDID-1", (state) => ({ ...state, app: "com.earlier", video }));
		await claimOnHost(ctx, { ...input, idempotencyKey: "same", remoteArgs: [] });
		expect(readState(ctx, "UDID-1").app).toBeUndefined();
		expect(readState(ctx, "UDID-1").video).toEqual(video);
		updateState(ctx, "UDID-1", (state) => ({ ...state, app: "com.mine" }));
		await claimOnHost(ctx, { ...input, idempotencyKey: "same", remoteArgs: [] });
		expect(readState(ctx, "UDID-1").app).toBe("com.mine");
	});

	test("a record that cannot be written does not fail the claim the leases are already recorded for", async () => {
		const ctx = context(() => ({ stdout: claimed() }));
		updateState(ctx, "UDID-1", (state) => ({ ...state, app: "com.earlier" }));
		const dir = uiDir(ctx, "UDID-1");
		chmodSync(dir, 0o500);
		try {
			const r = await claimOnHost(ctx, { ...input, remoteArgs: [] });
			expect(r.success).toBe(true);
			expect(hostLeases(ctx.db.listLeases())).toHaveLength(1);
		} finally {
			chmodSync(dir, 0o700);
		}
	});

	test("a repeat claim marks the lease as one the caller already held; a first claim does not", async () => {
		const ctx = context(() => ({ stdout: claimed() }));
		const first = await claimOnHost(ctx, { ...input, idempotencyKey: "same", remoteArgs: [] });
		const again = await claimOnHost(ctx, { ...input, idempotencyKey: "same", remoteArgs: [] });
		if (!(first.success && again.success)) throw new Error("claim failed");
		expect(first.data.claimed[0]?.existing).toBeUndefined();
		expect(again.data.claimed[0]?.existing).toBe(true);
	});

	test("a remote lease recorded here for another owner fails the claim and releases only the new ones", async () => {
		const remotes: string[][] = [];
		const ctx = context((remote) => (remote[0] === "claim" ? { stdout: claimed(2) } : { stdout: "{}" }), remotes);
		ctx.db.insertLease(
			{
				resource: {
					kind: "host-device",
					host: "mac",
					remoteLeaseId: "R1",
					platform: "ios",
					id: "UDID-1",
					name: "warden-iphone-1",
				},
				owner: { kind: "agent", sessionId: "someone-else", cwd: "/" },
				ttlMs: 60_000,
			},
			ctx.now()
		);
		const r = await claimOnHost(ctx, { ...input, idempotencyKey: "k", remoteArgs: ["--count", "2"] });
		expect(!r.success && r.error).toContain("R1");
		expect(remotes.find((x) => x[0] === "release")).toEqual(["release", "R2", "--json"]);
		expect(hostLeases(ctx.db.listLeases()).map((l) => l.resource.remoteLeaseId)).toEqual(["R1"]);
	});

	test("three unreachable tries is HOST_UNREACHABLE; auth is not retried", async () => {
		const down = context(() => ({ exitCode: 255, stderr: "ssh: connect to host mac.tail: No route to host" }));
		const r = await claimOnHost(down, { ...input, remoteArgs: [] }, { retryDelayMs: 0 });
		expect(!r.success && r.error).toStartWith("HOST_UNREACHABLE: ");
		const remotes: string[][] = [];
		const denied = context(() => ({ exitCode: 255, stderr: "me@mac.tail: Permission denied (publickey)." }), remotes);
		const a = await claimOnHost(denied, { ...input, remoteArgs: [] }, { retryDelayMs: 0 });
		expect(!a.success && a.error).toStartWith("HOST_AUTH: ");
		expect(remotes).toHaveLength(1);
	});

	test("the host's coded claim failure keeps its code (and exit), prefixed with the host", async () => {
		const ctx = context(() => ({
			exitCode: 7,
			stdout: JSON.stringify({
				ok: false,
				command: "claim",
				error: { message: "no room", code: "NO_CAPACITY", capacityReason: "ram-budget" },
			}),
		}));
		const r = await claimOnHost(ctx, { ...input, remoteArgs: [] }, {});
		expect(!r.success && r.error).toBe("NO_CAPACITY[ram-budget]: mac: no room");
		expect(hostLeases(ctx.db.listLeases())).toHaveLength(0);
	});

	test("an unknown host is HOST_UNKNOWN", async () => {
		const ctx = context(() => ({}));
		const r = await claimOnHost(ctx, { ...input, host: "nope", remoteArgs: [] }, {});
		expect(!r.success && r.error).toStartWith("HOST_UNKNOWN: ");
	});

	test("a hosted Mac's session end caps the local TTL; a session already over refuses", async () => {
		const now = 1_000_000;
		const soon = context(() => ({ stdout: claimed() }), [], { ...HOST, expiresAt: now + 5 * 60_000 });
		await claimOnHost(soon, { ...input, remoteArgs: [] }, {});
		const [lease] = hostLeases(soon.db.listLeases());
		expect(lease?.ttlMs).toBe(5 * 60_000);
		expect(lease?.resource.expiresAt).toBe(now + 5 * 60_000);
		const over = context(() => ({ stdout: claimed() }), [], { ...HOST, expiresAt: now - 1 });
		const r = await claimOnHost(over, { ...input, remoteArgs: [] }, {});
		expect(!r.success && r.error).toContain("session ended");
	});

	test("the host's wait reasons are passed on; its JSON answer is not", async () => {
		const lines: string[] = [];
		const ctx = testContext([], {
			exec: async (_cmd, opts) => {
				for (const line of ["waiting: 2 ahead in the boot queue", ...claimed().split("\n")]) opts?.onLine?.(line);
				return { exitCode: 0, stdout: claimed(), stderr: "waiting: 2 ahead in the boot queue\n" };
			},
		});
		ctxs.push(ctx);
		putHost(ctx.db, HOST);
		await claimOnHost(ctx, { ...input, remoteArgs: [], onWait: (l) => lines.push(l) }, {});
		expect(lines).toEqual(["waiting: 2 ahead in the boot queue"]);
	});
});

describe("forwarding", () => {
	async function claimTwo(ctx: TestContext) {
		const r = await claimOnHost(ctx, { ...input, remoteArgs: ["--count", "2"] }, {});
		if (!r.success) throw new Error(r.error);
		return hostLeases(ctx.db.listLeases());
	}

	test("heartbeat renews the remote leases, one ssh per host", async () => {
		const remotes: string[][] = [];
		const ctx = context(
			(remote) =>
				remote[0] === "claim" ? { stdout: claimed(2) } : { stdout: '{"heartbeat":["R1","R2"],"unknown":[]}' },
			remotes
		);
		const leases = await claimTwo(ctx);
		expect(await heartbeatHostLeases(ctx, leases)).toEqual({ notes: [], gone: [], failed: [] });
		expect(remotes.at(-1)).toEqual(["heartbeat", "R1", "R2", "--json"]);
		expect(remotes).toHaveLength(2);
	});

	test("heartbeat reports leases the host no longer holds, and an unreachable host", async () => {
		let down = false;
		const ctx = context((remote) => {
			if (remote[0] === "claim") return { stdout: claimed(2) };
			if (down) return { exitCode: 255, stderr: "ssh: connect to host mac.tail: Connection refused" };
			return { exitCode: 1, stdout: '{"heartbeat":["R1"],"unknown":["R2"]}' };
		});
		const leases = await claimTwo(ctx);
		const gone = await heartbeatHostLeases(ctx, leases);
		expect(gone.gone.map((l) => l.resource.remoteLeaseId)).toEqual(["R2"]);
		down = true;
		const unreachable = await heartbeatHostLeases(ctx, leases);
		expect(unreachable.notes[0]).toContain("HOST_UNREACHABLE");
		expect(unreachable.gone).toEqual([]);
		expect(unreachable.failed).toEqual(["mac"]);
	});

	test("heartbeat warns 10 minutes before a hosted Mac's session ends", async () => {
		const ctx = context(
			(remote) => (remote[0] === "claim" ? { stdout: claimed() } : { stdout: '{"heartbeat":["R1"],"unknown":[]}' }),
			[],
			{ ...HOST, expiresAt: 1_000_000 + 9 * 60_000 }
		);
		const r = await claimOnHost(ctx, { ...input, remoteArgs: [] }, {});
		if (!r.success) throw new Error(r.error);
		const { notes } = await heartbeatHostLeases(ctx, hostLeases(ctx.db.listLeases()));
		expect(notes[0]).toContain("mac's session ends in 9m");
	});

	test("release forwards the remote ids (and --shutdown); an unreachable host is a note", async () => {
		const remotes: string[][] = [];
		let down = false;
		const ctx = context((remote) => {
			if (remote[0] === "claim") return { stdout: claimed(2) };
			if (down) return { exitCode: 255, stderr: "ssh: connect to host mac.tail: Connection refused" };
			return { stdout: '{"released":["R1","R2"],"shutdown":["UDID-1"],"deleted":["UDID-1"],"notes":["kept UDID-2"]}' };
		}, remotes);
		const leases = await claimTwo(ctx);
		expect(await releaseHostLeases(ctx, leases, { shutdown: true })).toEqual({
			released: ["R1", "R2"],
			notes: [],
			failed: [],
			shutdown: ["UDID-1"],
			deleted: ["UDID-1"],
			hostNotes: ["kept UDID-2"],
		});
		expect(remotes.at(-1)).toEqual(["release", "R1", "R2", "--json", "--shutdown"]);
		down = true;
		const r = await releaseHostLeases(ctx, leases, {});
		expect(r.released).toEqual([]);
		expect(r.notes[0]).toContain("will be retried");
	});
});

describe("a repeat claim handed back a lease whose release was already on its way", () => {
	const claimAnswer = (id: string) => ({
		stdout: JSON.stringify({
			leases: [{ leaseId: id, platform: "ios", udid: `UDID-${id}`, name: id, action: "reuse" }],
		}),
	});
	/** The host hands back R1 while it holds it, then a new lease; `sleep` stands for the time the other send takes. */
	function setup(sleep: (ctx: TestContext, end: () => void) => void = () => undefined) {
		const remotes: string[][] = [];
		const state = { r1: true };
		const ctx = context((remote) => {
			if (remote[0] === "claim") return claimAnswer(state.r1 ? "R1" : "R9");
			if (remote[0] === "heartbeat") {
				return state.r1
					? { stdout: '{"heartbeat":["R1"],"unknown":[]}' }
					: { exitCode: 1, stdout: '{"heartbeat":[],"unknown":["R1"]}' };
			}
			return { stdout: '{"released":[],"unknown":[]}' };
		}, remotes);
		const r1 = {
			kind: "host-device" as const,
			host: "mac",
			remoteLeaseId: "R1",
			platform: "ios" as const,
			id: "UDID-R1",
			name: "R1",
		};
		const owe = () => {
			ctx.db.insertLease({ resource: r1, owner: OWNER, ttlMs: 1 }, 0);
			ctx.db.reclaimStale(ctx.now(), () => false);
		};
		const end = () => {
			state.r1 = false;
			ctx.db.settleFarReleases([r1]);
		};
		const claim = async () => {
			const r = await claimOnHost(
				ctx,
				{ ...input, remoteArgs: [], idempotencyKey: "k" },
				{ sleep: async () => sleep(ctx, end) }
			);
			if (!r.success) throw new Error(r.error);
			return r.data.claimed.map((c) => c.lease.resource.remoteLeaseId);
		};
		const verbs = () => remotes.map((r) => r[0]);
		return { ctx, r1, owe, end, claim, verbs };
	}

	test("being sent now: waits for it, sees the lease is gone and claims again", async () => {
		const it = setup((_ctx, end) => end());
		it.owe();
		it.ctx.db.takeFarReleases(it.ctx.now());
		expect(await it.claim()).toEqual(["R9"]);
		expect(hostLeases(it.ctx.db.listLeases()).map((l) => l.resource.remoteLeaseId)).toEqual(["R9"]);
	});

	test("being sent now and failing: the lease is kept, and never released afterwards", async () => {
		const it = setup((ctx) => ctx.db.unsentFarReleases([it.r1]));
		it.owe();
		it.ctx.db.takeFarReleases(it.ctx.now());
		expect(await it.claim()).toEqual(["R1"]);
		expect(it.verbs()).toEqual(["claim", "heartbeat"]);
		expect(it.ctx.db.farReleasesDue(Number.MAX_SAFE_INTEGER)).toBe(0);
	});

	test("ended there while the host's answer was on its way: claims again", async () => {
		const it = setup();
		it.owe();
		it.ctx.db.takeFarReleases(it.ctx.now());
		const exec = it.ctx.exec;
		let first = true;
		it.ctx.exec = async (cmd, opts) => {
			const answer = await exec(cmd, opts);
			if (first) it.end();
			first = false;
			return answer;
		};
		expect(await it.claim()).toEqual(["R9"]);
	});

	test("owed but not sent yet: the release is dropped, the host is not asked again", async () => {
		const it = setup();
		it.owe();
		expect(await it.claim()).toEqual(["R1"]);
		expect(it.verbs()).toEqual(["claim"]);
		expect(it.ctx.db.farReleasesDue(Number.MAX_SAFE_INTEGER)).toBe(0);
	});

	test("a send that never ends is waited for no longer than it may take", async () => {
		const it = setup();
		it.owe();
		it.ctx.db.takeFarReleases(it.ctx.now());
		expect(await it.claim()).toEqual(["R1"]);
	});
});

describe("releaseViewedLease (warden view closing a host lease)", () => {
	const viewed = (ctx: TestContext) =>
		ctx.db.insertLease(
			{
				resource: {
					kind: "host-device",
					host: "mac",
					remoteLeaseId: "R1",
					platform: "ios",
					id: "UDID-1",
					name: "warden-iphone-1",
				},
				owner: OWNER,
				ttlMs: 60_000,
			},
			ctx.now()
		);

	test("releases it on the host, then here", async () => {
		const { releaseViewedLease } = await import("./view-run");
		const remotes: string[][] = [];
		const ctx = context(() => ({ stdout: '{"released":["R1"]}' }), remotes);
		const lease = viewed(ctx);
		const said = await releaseViewedLease(ctx, hostLeases([lease])[0] ?? assertNever());
		expect(said).toBe(`released ${lease.id} here and R1 on mac`);
		expect(remotes.at(-1)).toEqual(["release", "R1", "--json"]);
		expect(ctx.db.getLease(lease.id)).toBeUndefined();
		// released here before the ssh call, which says what it is doing (a second Ctrl-C only leaves the host's copy)
		expect(ctx.stderr.join("\n")).toContain(`released ${lease.id} here; releasing R1 on mac…`);
	});

	test("with shutdown: release --shutdown on the host, and the device it shut down is named", async () => {
		const { releaseViewedLease } = await import("./view-run");
		const remotes: string[][] = [];
		const ctx = context(() => ({ stdout: '{"released":["R1"],"shutdown":["UDID-1"],"notes":[]}' }), remotes);
		const lease = viewed(ctx);
		const said = await releaseViewedLease(ctx, hostLeases([lease])[0] ?? assertNever(), { shutdown: true });
		expect(remotes.at(-1)).toEqual(["release", "R1", "--json", "--shutdown"]);
		expect(said).toBe(`released ${lease.id} here and R1 on mac; shut down warden-iphone-1`);
	});

	test("a device the host may not shut down (not created by warden, not booted by the claim) is left running, saying why", async () => {
		const { releaseViewedLease } = await import("./view-run");
		const why = "kept warden-iphone-1: booted by someone else";
		const ctx = context(() => ({ stdout: JSON.stringify({ released: ["R1"], shutdown: [], notes: [why] }) }));
		const lease = viewed(ctx);
		const said = await releaseViewedLease(ctx, hostLeases([lease])[0] ?? assertNever(), { shutdown: true });
		expect(said).toBe(`released ${lease.id} here and R1 on mac; warden-iphone-1 left running (${why})`);
	});

	test("the local lease is gone before the host is asked", async () => {
		const { releaseViewedLease } = await import("./view-run");
		let localAtSsh: unknown = "unset";
		const ctx = context(() => ({ stdout: '{"released":["R1"]}' }));
		const lease = viewed(ctx);
		const exec = ctx.exec;
		ctx.exec = async (cmd, opts) => {
			localAtSsh = ctx.db.getLease(lease.id);
			return exec(cmd, opts);
		};
		await releaseViewedLease(ctx, hostLeases([lease])[0] ?? assertNever());
		expect(localAtSsh).toBeUndefined();
	});

	test("an unreachable host: released here, and the message names the remote TTL", async () => {
		const { releaseViewedLease } = await import("./view-run");
		const ctx = context(() => ({ exitCode: 255, stderr: "ssh: connect to host mac.tail: Connection refused" }));
		const lease = viewed(ctx);
		const said = await releaseViewedLease(ctx, hostLeases([lease])[0] ?? assertNever());
		expect(said).toContain(`released ${lease.id} here; not on mac (`);
		expect(said).toContain("Connection refused");
		expect(said).toContain("will be retried");
		expect(ctx.db.getLease(lease.id)).toBeUndefined();
	});
});

function assertNever(): never {
	throw new Error("expected a host lease");
}

describe("claimOnHost, interrupted", () => {
	const input = { host: "mac", platform: "ios" as const, owner: OWNER, ttlMs: 60_000, remoteArgs: [] };
	const claims = (remotes: string[][]) => remotes.filter((r) => r[0] === "claim");

	test("sends nothing once aborted", async () => {
		const remotes: string[][] = [];
		const ctx = context(() => ({ stdout: claimed() }), remotes);
		const r = await claimOnHost(ctx, { ...input, signal: AbortSignal.abort() });
		expect(!r.success && r.error).toBe(INTERRUPTED);
		expect(remotes).toEqual([]);
	});

	test("an abort while waiting to retry sends no other claim, and says the host's lease expires", async () => {
		const remotes: string[][] = [];
		const controller = new AbortController();
		const ctx = context(() => ({ exitCode: 255, stderr: "ssh: connection refused" }), remotes);
		const r = await claimOnHost(
			ctx,
			{ ...input, signal: controller.signal },
			{ retryDelayMs: 0, sleep: async () => controller.abort() }
		);
		expect(!r.success && r.error).toBe(INTERRUPTED);
		expect(claims(remotes)).toHaveLength(1);
		expect(ctx.stderr.join("\n")).toContain("expires after 90s");
	});

	test("releases a lease the host answered with although ssh was killed", async () => {
		const remotes: string[][] = [];
		const controller = new AbortController();
		const ctx = context((remote) => {
			if (remote[0] !== "claim") return { stdout: "{}" };
			controller.abort();
			return { exitCode: 143, stdout: claimed() };
		}, remotes);
		const r = await claimOnHost(ctx, { ...input, signal: controller.signal });
		expect(!r.success && r.error).toBe(INTERRUPTED);
		expect(remotes.at(-1)).toEqual(["release", "R1", "--json"]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("a repeat claim stopped the same way leaves the first claim's lease on the host alone", async () => {
		const remotes: string[][] = [];
		const controller = new AbortController();
		let claimsSeen = 0;
		const ctx = context((remote) => {
			if (remote[0] !== "claim") return { stdout: "{}" };
			if (++claimsSeen === 1) return { stdout: claimed() };
			controller.abort();
			return { exitCode: 143, stdout: claimed() };
		}, remotes);
		const first = await claimOnHost(ctx, { ...input, idempotencyKey: "same" });
		expect(first.success).toBe(true);
		const again = await claimOnHost(ctx, { ...input, idempotencyKey: "same", signal: controller.signal });
		expect(!again.success && again.error).toBe(INTERRUPTED);
		expect(remotes.filter((r) => r[0] === "release")).toEqual([]);
		expect(hostLeases(ctx.db.listLeases())).toHaveLength(1);
	});
});

describe("claimOnHost, waiting for the device", () => {
	/** `testContext` turns the wait off (`WARDEN_HOST_WARM=0`); these tests turn it back on. */
	const warming = (stdout: string, remotes: string[][] = []) => {
		const ctx = context(() => ({ stdout }), remotes);
		ctx.env.WARDEN_HOST_WARM = undefined;
		return ctx;
	};
	const READY = { kind: "ready", ms: 0, tries: 1 } as const;

	test("each device the host claimed is waited for before the claim is handed back", async () => {
		const ctx = warming(claimed(2));
		const lines: string[] = [];
		const waitedFor: string[][] = [];
		const r = await claimOnHost(
			ctx,
			{ ...input, remoteArgs: ["--count", "2"], onWait: (line) => lines.push(line) },
			{
				ready: async (_ctx, leases, opts) => {
					waitedFor.push(leases.map((l) => l.resource.id));
					opts?.onWait?.("warden-iphone-1: ready after 96 s");
					return new Map(leases.map((l) => [l.id, READY]));
				},
			}
		);
		expect(r.success).toBe(true);
		expect(waitedFor).toEqual([["UDID-1", "UDID-2"]]);
		expect(lines).toContain("warden-iphone-1: ready after 96 s");
	});

	test("the host's keepalive is started before the wait: a holder killed while it waits is cleaned up after", async () => {
		const ctx = warming(claimed());
		const order: string[] = [];
		const r = await claimOnHost(
			ctx,
			{ ...input, remoteArgs: [] },
			{
				keepalive: (_ctx, host) => void order.push(`keepalive ${host}`),
				ready: async () => {
					order.push("wait");
					return new Map();
				},
			}
		);
		expect(r.success).toBe(true);
		expect(order).toEqual(["keepalive mac", "wait"]);
	});

	test("WARDEN_HOST_WARM=0 hands the device back as soon as the host answers", async () => {
		const ctx = context(() => ({ stdout: claimed() }));
		ctx.env.WARDEN_HOST_WARM = "0";
		let waits = 0;
		const r = await claimOnHost(
			ctx,
			{ ...input, remoteArgs: [] },
			{
				ready: async () => {
					waits++;
					return new Map();
				},
			}
		);
		expect(r.success).toBe(true);
		expect(waits).toBe(0);
	});

	test("a caller that warms nothing (warm: false) is not made to wait", async () => {
		const ctx = warming(claimed());
		let waits = 0;
		const r = await claimOnHost(
			ctx,
			{ ...input, warm: false, remoteArgs: [] },
			{
				ready: async () => {
					waits++;
					return new Map();
				},
			}
		);
		expect(r.success).toBe(true);
		expect(waits).toBe(0);
	});

	test("a device that never answered is still claimed: the wait's warning is all there is", async () => {
		const ctx = warming(claimed());
		const r = await claimOnHost(
			ctx,
			{ ...input, remoteArgs: [] },
			{
				ready: async (_ctx, leases) =>
					new Map(
						leases.map((l) => [l.id, { kind: "not-ready", ms: 240_000, tries: 40, error: "E_TIMEOUT" } as const])
					),
			}
		);
		expect(r.success).toBe(true);
		expect(hostLeases(ctx.db.listLeases())).toHaveLength(1);
	});

	test("a run interrupted during the wait gets its leases back, to release them", async () => {
		const remotes: string[][] = [];
		const ctx = warming(claimed(), remotes);
		const controller = new AbortController();
		const r = await claimOnHost(
			ctx,
			{ ...input, remoteArgs: [], signal: controller.signal },
			{
				ready: async (_ctx, leases) => {
					controller.abort();
					return new Map(leases.map((l) => [l.id, { kind: "interrupted" } as const]));
				},
			}
		);
		expect(r.success).toBe(true);
		expect(r.success && r.data.claimed.map((c) => c.lease.resource.remoteLeaseId)).toEqual(["R1"]);
		expect(remotes.filter((remote) => remote[0] === "release")).toEqual([]);
	});

	test("an Android claim is not waited for", async () => {
		const android = JSON.stringify({
			leases: [{ leaseId: "R1", platform: "android", udid: "emulator-5554", name: "warden-pixel-1", action: "boot" }],
		});
		const ctx = warming(android);
		let waits = 0;
		const r = await claimOnHost(
			ctx,
			{ ...input, platform: "android", remoteArgs: [] },
			{
				ready: async () => {
					waits++;
					return new Map();
				},
			}
		);
		expect(r.success).toBe(true);
		expect(waits).toBe(0);
	});
});
