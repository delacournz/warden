import { afterEach, describe, expect, test } from "bun:test";
import type { ExecResult } from "@delacour/warden-core/exec";
import { FAR_RELEASE_BACKOFF_MS, FAR_RELEASE_GIVE_UP_MS } from "@delacour/warden-core/far-releases";
import { putHost } from "@delacour/warden-core/hosts/registry";
import type { Lease, Owner, Resource } from "@delacour/warden-core/types";
import { kickFarReleases, maybeAutoGc } from "./autogc";
import { claimCommand } from "./commands/claim";
import { gcCommand } from "./commands/gc";
import { hookCommand } from "./commands/hook";
import { releaseCommand } from "./commands/release";
import { releaseExpiredElsewhere } from "./far-release";
import { fakeServer } from "./remote/api.testing";
import { fakeSimctl, OWNER_ENV, wardenSim } from "./simctl.testing";
import { type TestContext, testContext } from "./testing";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

const owner: Owner = { kind: "agent", sessionId: "gone", cwd: "/" };
const ON_HOST: Resource = {
	kind: "host-device",
	host: "mac",
	remoteLeaseId: "R1",
	platform: "ios",
	id: "HOST-UDID",
	name: "warden-iphone-1",
};
const HOSTED: Resource = { kind: "remote-device", platform: "ios", id: "rd1", name: "iphone-17" };
const TTL = 60_000;
const START = 10 * TTL;

type HostAnswer = "released" | "unknown" | "unreachable" | "refused";
type World = { now: number; host: HostAnswer; apiDown: boolean; onHost: string[][] };

function hostAnswer(answer: HostAnswer): ExecResult {
	switch (answer) {
		case "unreachable":
			return { exitCode: 255, stdout: "", stderr: "ssh: connect to host mac.tail: Connection refused" };
		case "refused":
			return { exitCode: 1, stdout: '{"ok":false,"error":{"message":"busy"}}', stderr: "" };
		case "unknown":
			return { exitCode: 1, stdout: '{"released":[],"unknown":["R1"]}', stderr: "" };
		case "released":
			return { exitCode: 0, stdout: '{"released":["R1"],"unknown":[]}', stderr: "" };
	}
}

/** This machine with a host and a hosted device, a clock to move, and what each far side was asked. */
function world() {
	const w: World = { now: START, host: "released", apiDown: false, onHost: [] };
	const server = fakeServer();
	server.devices.set("rd1", {
		id: "rd1",
		platform: "ios",
		status: "ready",
		idleTimeoutS: 300,
		startedAt: "2026-10-30T00:00:00.000Z",
	});
	const simctl = fakeSimctl([wardenSim(1)], []);
	const ctx = testContext([], {
		now: () => w.now,
		fetch: async (url, init) => {
			if (w.apiDown) throw new Error("connection refused");
			return server.fetch(url, init);
		},
		exec: async (cmd, opts) => {
			if (cmd[0] !== "ssh") return simctl(cmd, opts);
			w.onHost.push(cmd.slice(cmd.indexOf("--") + 2));
			return hostAnswer(w.host);
		},
	});
	ctxs.push(ctx);
	ctx.env = {
		...ctx.env,
		...OWNER_ENV,
		WARDEN_EPHEMERAL: "0",
		WARDEN_API_URL: "https://api.test",
		WARDEN_TOKEN: server.token,
	};
	putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
	const take = (resource: Resource, at = 0): Lease => ctx.db.insertLease({ resource, owner, ttlMs: TTL }, at);
	const stops = () => server.calls.filter((c) => c.method === "DELETE").map((c) => c.path);
	return { w, ctx, server, take, stops };
}

const RELEASED = ["release", "R1", "--json", "--shutdown"];
const STOPPED = "/v1/devices/rd1";

describe("releaseExpiredElsewhere", () => {
	test("an expired lease is released once on the far side; a second pass sends nothing", async () => {
		const { w, ctx, take, stops } = world();
		take(ON_HOST);
		take(HOSTED);
		expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
		expect(ctx.db.listLeases()).toEqual([]);
		expect(w.onHost).toEqual([RELEASED]);
		expect(stops()).toEqual([STOPPED]);
		w.now += FAR_RELEASE_GIVE_UP_MS;
		await releaseExpiredElsewhere(ctx);
		expect(w.onHost).toHaveLength(1);
		expect(stops()).toHaveLength(1);
	});

	test("two passes at once send one release", async () => {
		const { w, ctx, take, stops } = world();
		take(ON_HOST);
		take(HOSTED);
		await Promise.all([releaseExpiredElsewhere(ctx), releaseExpiredElsewhere(ctx)]);
		expect(w.onHost).toEqual([RELEASED]);
		expect(stops()).toEqual([STOPPED]);
	});

	test("an alive lease is untouched: heartbeat within the TTL, or its process still running", async () => {
		const { w, ctx, server, take } = world();
		take(ON_HOST, START - TTL);
		ctx.db.insertLease({ resource: HOSTED, owner, ttlMs: TTL, pid: process.pid }, 0);
		expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
		expect(ctx.db.listLeases()).toHaveLength(2);
		expect(w.onHost).toEqual([]);
		expect(server.calls).toEqual([]);
	});

	test("an unreachable far side is tried again after the backoff, and no more once it answers", async () => {
		const { w, ctx, take, stops } = world();
		w.host = "unreachable";
		w.apiDown = true;
		take(ON_HOST);
		take(HOSTED);
		const notes = (await releaseExpiredElsewhere(ctx)).join("\n");
		expect(notes).toContain("mac");
		expect(notes).toContain("rd1");
		await releaseExpiredElsewhere(ctx);
		expect(w.onHost).toHaveLength(1);
		w.host = "released";
		w.apiDown = false;
		w.now += FAR_RELEASE_BACKOFF_MS;
		await releaseExpiredElsewhere(ctx);
		expect(w.onHost).toHaveLength(2);
		expect(stops()).toEqual([STOPPED]);
		w.now += FAR_RELEASE_GIVE_UP_MS;
		expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
		expect(w.onHost).toHaveLength(2);
	});

	test("a far side that stays unreachable is given up on, and said so once", async () => {
		const { w, ctx, take } = world();
		w.host = "unreachable";
		take(ON_HOST);
		await releaseExpiredElsewhere(ctx);
		w.now += FAR_RELEASE_GIVE_UP_MS;
		expect((await releaseExpiredElsewhere(ctx)).join("\n")).toContain("gave up");
		expect(w.onHost).toHaveLength(1);
		expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
	});

	test("a far side that already ended it counts as done", async () => {
		const { w, ctx, server, take } = world();
		w.host = "unknown";
		server.devices.delete("rd1");
		take(ON_HOST);
		take(HOSTED);
		expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
		w.now += FAR_RELEASE_GIVE_UP_MS;
		const asked = server.calls.length;
		expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
		expect(w.onHost).toHaveLength(1);
		expect(server.calls).toHaveLength(asked);
	});

	test("a host whose session is over is not asked", async () => {
		const { w, ctx, take } = world();
		take({ ...ON_HOST, expiresAt: START });
		expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
		expect(w.onHost).toEqual([]);
		expect(ctx.db.farReleasesDue(w.now + FAR_RELEASE_GIVE_UP_MS)).toBe(0);
	});

	test("an answer that names neither outcome is tried again", async () => {
		const { w, ctx, take } = world();
		w.host = "refused";
		take(ON_HOST);
		expect((await releaseExpiredElsewhere(ctx)).join("\n")).toContain("busy");
		expect(ctx.db.farReleasesDue(w.now + FAR_RELEASE_BACKOFF_MS)).toBe(1);
	});

	test("not found under another login than the claim's is no proof the device ended", async () => {
		const { w, ctx, server, take } = world();
		server.devices.delete("rd1");
		take({ ...HOSTED, account: "work" });
		await releaseExpiredElsewhere(ctx);
		expect(ctx.db.farReleasesDue(w.now + FAR_RELEASE_BACKOFF_MS)).toBe(1);
	});

	test("a far side whose client throws is a note, and the other is still released", async () => {
		const { w, ctx, take, stops } = world();
		ctx.exec = async () => {
			throw new Error("ssh: not found");
		};
		take(ON_HOST);
		take(HOSTED);
		expect((await releaseExpiredElsewhere(ctx)).join("\n")).toContain("ssh: not found");
		expect(stops()).toEqual([STOPPED]);
		expect(ctx.db.farReleasesDue(w.now + FAR_RELEASE_BACKOFF_MS)).toBe(1);
	});

	test("a hosted device API that never answers does not hold the pass", async () => {
		const { w, ctx, take } = world();
		ctx.fetch = () => new Promise(() => undefined);
		take(HOSTED);
		expect((await releaseExpiredElsewhere(ctx, { timeoutMs: 10 })).join("\n")).toContain("no answer");
		expect(ctx.db.farReleasesDue(w.now + FAR_RELEASE_BACKOFF_MS)).toBe(1);
	});
});

describe("warden release with the far side away", () => {
	const away = () => {
		const it = world();
		it.w.host = "unreachable";
		it.w.apiDown = true;
		const mine: Owner = { kind: "agent", sessionId: "me", cwd: "/" };
		const hold = (resource: Resource) => it.ctx.db.insertLease({ resource, owner: mine, ttlMs: TTL }, START);
		return { ...it, host: hold(ON_HOST), hosted: hold(HOSTED) };
	};
	const forms: Array<[string, (w: ReturnType<typeof away>) => string[]]> = [
		["by id", (w) => [w.host.id, w.hosted.id]],
		["--mine", () => ["--mine"]],
		["--all", () => ["--all"]],
	];
	for (const [form, argv] of forms) {
		test(`${form}: freed here, said to be retried, then sent once by a later pass`, async () => {
			const it = away();
			const { w, ctx, stops } = it;
			ctx.argv = [...argv(it), "--json"];
			expect(await releaseCommand.run(ctx)).toBe(0);
			const out = JSON.parse(ctx.stdout.join("\n"));
			expect([...out.released].sort()).toEqual([it.host.id, it.hosted.id].sort());
			expect(out.notes.filter((n: string) => n.includes("will be retried"))).toHaveLength(2);
			expect(ctx.db.listLeases()).toEqual([]);
			w.host = "released";
			w.apiDown = false;
			// its own try counts as the first: the next is a backoff away
			await releaseExpiredElsewhere(ctx);
			expect(w.onHost).toHaveLength(1);
			w.now += FAR_RELEASE_BACKOFF_MS;
			await Promise.all([releaseExpiredElsewhere(ctx), releaseExpiredElsewhere(ctx)]);
			expect(w.onHost).toEqual([RELEASED, RELEASED]);
			expect(stops()).toEqual([STOPPED]);
			w.now += FAR_RELEASE_GIVE_UP_MS;
			expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
			expect(w.onHost).toHaveLength(2);
		});
	}

	test("--udid too, and --no-shutdown is kept for the retry", async () => {
		const { w, ctx } = away();
		ctx.argv = ["--udid", ON_HOST.kind === "host-device" ? ON_HOST.id : "", "--no-shutdown"];
		expect(await releaseCommand.run(ctx)).toBe(0);
		w.host = "released";
		w.now += FAR_RELEASE_BACKOFF_MS;
		await releaseExpiredElsewhere(ctx);
		expect(w.onHost).toEqual([
			["release", "R1", "--json"],
			["release", "R1", "--json"],
		]);
	});

	test("--udid: a device here wins over a host's with the same id, and an id on two hosts selects neither", async () => {
		const { ctx, host } = away();
		const id = "emulator-5554";
		const at = (name: string): Resource => ({
			kind: "host-device",
			host: name,
			remoteLeaseId: "R7",
			platform: "android",
			id,
			name: "pixel",
		});
		const hold = (resource: Resource) => ctx.db.insertLease({ resource, owner, ttlMs: TTL }, START).id;
		const far = [hold(at("mac")), hold(at("other"))];
		const here = hold({ kind: "device", platform: "android", id, name: "pixel" });
		ctx.argv = ["--udid", id];
		expect(await releaseCommand.run(ctx)).toBe(0);
		expect(ctx.db.getLease(here)).toBeUndefined();
		expect(await releaseCommand.run(ctx)).toBe(1);
		for (const l of [...far, host.id]) expect(ctx.db.getLease(l)).toBeDefined();
	});

	test("given up a day later, once", async () => {
		const { w, ctx } = away();
		ctx.argv = ["--all"];
		await releaseCommand.run(ctx);
		w.now += FAR_RELEASE_GIVE_UP_MS;
		const notes = await releaseExpiredElsewhere(ctx);
		expect(notes.filter((n) => n.includes("gave up"))).toHaveLength(2);
		expect(w.onHost).toHaveLength(1);
		expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
	});

	test("reached, or already ended there: nothing is owed", async () => {
		for (const answer of ["released", "unknown"] as const) {
			const { w, ctx, server } = away();
			w.host = answer;
			w.apiDown = false;
			if (answer === "unknown") server.devices.delete("rd1");
			ctx.argv = ["--mine", "--json"];
			expect(await releaseCommand.run(ctx)).toBe(0);
			expect(ctx.stdout.join("\n")).not.toContain("will be retried");
			w.now += FAR_RELEASE_GIVE_UP_MS;
			expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
			expect(w.onHost).toHaveLength(1);
		}
	});

	test("a lease on the same resource taken since is never released", async () => {
		const { w, ctx, stops } = away();
		ctx.argv = ["--all"];
		await releaseCommand.run(ctx);
		w.host = "released";
		w.apiDown = false;
		w.now += FAR_RELEASE_BACKOFF_MS;
		const again = [ON_HOST, HOSTED].map((r) => ctx.db.insertLease({ resource: r, owner, ttlMs: TTL }, w.now).id);
		await releaseExpiredElsewhere(ctx);
		expect(w.onHost).toHaveLength(1);
		expect(stops()).toEqual([]);
		expect(
			ctx.db
				.listLeases()
				.map((l) => l.id)
				.sort()
		).toEqual(again.sort());
	});

	test("a release killed while it was sending is retried as well", async () => {
		const { w, ctx, host } = away();
		ctx.exec = () => new Promise(() => undefined);
		const { releaseHostLeases } = await import("./hosts/claim");
		void releaseHostLeases(ctx, [host], { shutdown: true });
		ctx.db.deleteLeases([host.id]);
		expect(ctx.db.farReleasesDue(w.now + FAR_RELEASE_GIVE_UP_MS)).toBe(1);
	});
});

describe("warden hook session-end", () => {
	for (const [reason, sent] of [
		["clear", ["release", "R1", "--json"]],
		["exit", RELEASED],
	] as const) {
		test(`${reason}, with no background work: asks no far side itself, and gc's pass releases there`, async () => {
			const { w, ctx, server, take, stops } = world();
			take(ON_HOST, START);
			take(HOSTED, START);
			ctx.argv = ["session-end"];
			ctx.readStdin = async () => JSON.stringify({ session_id: "gone", reason });
			expect(await hookCommand.run(ctx)).toBe(0);
			expect(ctx.db.listLeases()).toEqual([]);
			expect(w.onHost).toEqual([]);
			expect(server.calls).toEqual([]);
			expect(await releaseExpiredElsewhere(ctx)).toEqual([]);
			expect(w.onHost).toEqual([[...sent]]);
			expect(stops()).toEqual([STOPPED]);
		});
	}
});

describe("warden gc", () => {
	test("releases an expired lease on the far side once, retries a failure and names it in its notes", async () => {
		const { w, ctx, take, stops } = world();
		w.host = "unreachable";
		const [host, hosted] = [take(ON_HOST), take(HOSTED)];
		ctx.argv = ["--json"];
		expect(await gcCommand.run(ctx)).toBe(0);
		const out = JSON.parse(ctx.stdout.join("\n"));
		expect([...out.reclaimed].sort()).toEqual([host.id, hosted.id].sort());
		expect(out.notes.join("\n")).toContain("mac");
		expect(w.onHost).toEqual([RELEASED]);
		expect(stops()).toEqual([STOPPED]);
		w.host = "released";
		for (let i = 0; i < 2; i++) {
			w.now += FAR_RELEASE_BACKOFF_MS;
			expect(await gcCommand.run(ctx)).toBe(0);
		}
		expect(w.onHost).toEqual([RELEASED, RELEASED]);
		expect(stops()).toEqual([STOPPED]);
	});
});

describe("the next claim", () => {
	type Spawned = { cmd: string[]; env: Record<string, string | undefined> };
	const spawner = () => {
		const spawned: Spawned[] = [];
		return { spawned, run: (cmd: string[], env: Spawned["env"]) => void spawned.push({ cmd, env }) };
	};

	test("drops the expired lease and records its release, without asking the far side itself", async () => {
		const { w, ctx, server, take } = world();
		w.host = "unreachable";
		w.apiDown = true;
		take(ON_HOST);
		take(HOSTED);
		ctx.argv = ["ios", "--json"];
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(ctx.db.listLeases().map((l) => l.resource.kind)).toEqual(["device"]);
		expect(w.onHost).toEqual([]);
		expect(server.calls).toEqual([]);
		expect(ctx.db.farReleasesDue(w.now)).toBe(2);
	});

	test("then starts the pass in the background, whatever the gc throttle says, as this machine", () => {
		const { w, ctx, take } = world();
		ctx.env = { ...ctx.env, WARDEN_BACKGROUND: "1", WARDEN_AUTO_GC: "0", WARDEN_HOST_OWNER: "someone" };
		take(ON_HOST);
		ctx.db.reclaimStale(w.now, () => false);
		const s = spawner();
		maybeAutoGc(ctx, ["warden"], s.run, { nice: [] });
		expect(s.spawned.map((x) => x.cmd)).toEqual([["warden", "__far-release"]]);
		expect(s.spawned[0]?.env).not.toHaveProperty("WARDEN_HOST_OWNER");
	});

	test("an expired lease nothing has dropped yet starts it too; nothing due, or no background work, does not", () => {
		const { w, ctx, take } = world();
		const s = spawner();
		const kick = (background: string) => {
			ctx.env = { ...ctx.env, WARDEN_BACKGROUND: background };
			kickFarReleases(ctx, ["warden"], s.run);
			return s.spawned.length;
		};
		take(HOSTED, w.now);
		expect(kick("1")).toBe(0);
		w.now += TTL + 1;
		expect(kick("0")).toBe(0);
		expect(kick("1")).toBe(1);
	});

	test("a background pass that cannot start never fails the claim", () => {
		const { ctx, take } = world();
		ctx.env = { ...ctx.env, WARDEN_BACKGROUND: "1" };
		take(ON_HOST);
		const fail = () => {
			throw new Error("EAGAIN");
		};
		expect(() => kickFarReleases(ctx, ["warden"], fail)).not.toThrow();
	});
});
