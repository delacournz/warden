import { afterEach, describe, expect, test } from "bun:test";
import type { Owner } from "@delacour/warden-core/types";
import type { FramesReply, OpenReply, ViewError, ViewStart } from "@delacour/warden-embed/device-view";
import type { DisplayOrientation } from "@delacour/warden-embed/geometry";
import { ok, type Result } from "@delacour/warden-types/result";
import { createEmbedSessions, type EmbedDeps } from "../../embed/sessions";
import { deltaUnit, fakeDevice, keyUnit, leaseFor, ME, OTHER } from "../../embed/sessions.testing";
import { testContext } from "../../testing";
import type { ViewCaller } from "./grants";
import { createDeviceViews, type DeviceViews } from "./service";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A user owner as every server one host starts would claim for: the host's pid. */
const HOST_PID: Owner = { kind: "user", pid: 77, cwd: "/" };
const session = (owner: Owner): ViewCaller => ({ kind: "session", owner });
const NOBODY: ViewCaller = { kind: "process" };

function setup(claimed: Record<string, Owner> = {}, encoder?: "own") {
	const time = { now: 1_000_000 };
	const ctx = testContext([], { now: () => time.now });
	cleanups.push(ctx.cleanup);
	const device = fakeDevice(encoder);
	const looks = { drawn: "portrait" as DisplayOrientation, count: 0 };
	/** one `warden mcp` process on this home */
	const server = (deps: EmbedDeps = {}, claims: Record<string, Owner> = claimed): DeviceViews => {
		const sessions = createEmbedSessions(ctx, { ...device.deps, pidAlive: () => true, ...deps });
		const views = createDeviceViews(ctx, {
			sessions,
			claimedOwner: (leaseId) => claims[leaseId],
			pidAlive: () => true,
			takeStill: async () => ok(new Uint8Array([1, 2, 3])),
			readDrawn: async () => {
				looks.count += 1;
				return ok(looks.drawn);
			},
		});
		cleanups.push(() => views.close());
		return views;
	};
	return { ctx, device, server, time, looks };
}

function value<T>(result: Result<T, ViewError>): T {
	if (!result.success) throw new Error(`${result.error.code} ${result.error.message}`);
	return result.data;
}
const code = (result: Result<unknown, ViewError>) => (result.success ? "ok" : result.error.code);

function tokenOf(start: ViewStart): string {
	expect(start.kind).toBe("device");
	return start.token;
}

function opened(reply: OpenReply): Extract<OpenReply, { state: "open" }> {
	if (reply.state !== "open") throw new Error(reply.state);
	return reply;
}

const mount = (token: string, viewer = "v1") => ({ token, viewer, reason: "mount" as const });
const ask = (token: string, sessionId: string, since = 0) => ({ token, sessionId, since });

async function ending(views: DeviceViews, token: string, sessionId: string): Promise<FramesReply> {
	for (let i = 0; i < 50; i++) {
		const reply = value(await views.frames(ask(token, sessionId, 1_000)));
		if (reply.state !== "live") return reply;
	}
	throw new Error("still live");
}

describe("device_view: which device a caller may show", () => {
	test("a session's one device: a device start with a token, and a sentence naming it", () => {
		const { ctx, server } = setup();
		leaseFor(ctx);
		const start = value(server().show(session(ME), {}));
		expect(start).toMatchObject({ kind: "device", name: "warden-iphone-1", platform: "ios" });
		expect(start.message).toContain("warden-iphone-1");
	});

	test("another session's lease is refused by id and by udid, with no token", () => {
		const { ctx, server } = setup();
		const lease = leaseFor(ctx, { owner: OTHER });
		expect(code(server().show(session(ME), { leaseId: lease.id }))).toBe("NOT_OWNER");
		expect(code(server().show(session(ME), { udid: "SIM-1" }))).toBe("NO_LEASE");
	});

	test("no device: a list start that lists nothing, until the session claims one", () => {
		const { ctx, server } = setup();
		leaseFor(ctx, { owner: OTHER });
		const views = server();
		const start = value(views.show(session(ME), {}));
		expect(start).toMatchObject({ kind: "list" });
		expect(value(views.list(start.token)).devices).toEqual([]);
		leaseFor(ctx, { id: "SIM-2" });
		const { devices } = value(views.list(start.token));
		expect(devices.map((d) => d.name)).toEqual(["warden-iphone-1"]);
	});

	test("several devices: a list start; each choice has its own token, which opens only its own device", async () => {
		const { ctx, server } = setup();
		const a = leaseFor(ctx);
		leaseFor(ctx, { id: "SIM-2" });
		leaseFor(ctx, { id: "SIM-3", owner: OTHER });
		const views = server();
		const start = value(views.show(session(ME), {}));
		const { devices } = value(views.list(start.token));
		expect(devices).toHaveLength(2);
		expect(code(await views.open(mount(start.token)))).toBe("NOT_OWNER");
		ctx.db.deleteLeases([a.id]);
		const answers = await Promise.all(devices.map((d) => views.open(mount(d.token))));
		expect(answers.map(code).sort()).toEqual(["LEASE_GONE", "ok"]);
	});

	test("udid picks one of several; a lease token lists only its own device", () => {
		const { ctx, server } = setup();
		leaseFor(ctx);
		leaseFor(ctx, { id: "SIM-2" });
		const views = server();
		const start = value(views.show(session(ME), { udid: "SIM-2" }));
		expect(value(views.list(tokenOf(start))).devices).toHaveLength(1);
	});

	test("a physical iPhone is UNSUPPORTED", () => {
		const { ctx, server } = setup();
		const lease = leaseFor(ctx, { id: "00008130-001A2B3C4D5E6F70" });
		expect(code(server().show(session(ME), { leaseId: lease.id }))).toBe("UNSUPPORTED");
	});
});

describe("device_view for a host that names no session", () => {
	test("opens the lease this process claimed", async () => {
		const { ctx, server } = setup();
		const lease = leaseFor(ctx, { owner: HOST_PID });
		const views = server({}, { [lease.id]: HOST_PID });
		const token = tokenOf(value(views.show(NOBODY, {})));
		expect(value(await views.open(mount(token))).state).toBe("open");
	});

	test("refuses every other lease: a session's, and one of the same host pid another process claimed", () => {
		const { ctx, server } = setup();
		const theirs = leaseFor(ctx, { owner: ME });
		const sibling = leaseFor(ctx, { id: "SIM-2", owner: HOST_PID });
		const views = server({}, {});
		for (const lease of [theirs, sibling]) {
			const refused = views.show(NOBODY, { leaseId: lease.id });
			expect(code(refused)).toBe("NOT_OWNER");
			expect(refused.success ? "" : refused.error.hint).toContain("ui_open");
		}
		const start = value(views.show(NOBODY, {}));
		expect(value(views.list(start.token)).devices).toEqual([]);
	});

	test("its view is answered by a sibling server: the host sends the view's calls to another one", async () => {
		const { ctx, server } = setup();
		const lease = leaseFor(ctx, { owner: HOST_PID });
		const token = tokenOf(value(server({}, { [lease.id]: HOST_PID }).show(NOBODY, {})));
		const sibling = server({}, {});
		expect(value(sibling.list(token)).devices.map((d) => d.name)).toEqual(["warden-iphone-1"]);
		const { sessionId } = opened(value(await sibling.open(mount(token))));
		expect(value(await sibling.frames(ask(token, sessionId))).state).toBe("live");
		expect(code(sibling.show(NOBODY, { leaseId: lease.id }))).toBe("NOT_OWNER");
	});

	test("a choice of several is answered by a sibling too, with the devices claimed here only", async () => {
		const { ctx, server } = setup();
		const a = leaseFor(ctx, { owner: HOST_PID });
		const b = leaseFor(ctx, { id: "SIM-2", owner: HOST_PID });
		leaseFor(ctx, { id: "SIM-3", owner: HOST_PID });
		const start = value(server({}, { [a.id]: HOST_PID, [b.id]: HOST_PID }).show(NOBODY, {}));
		expect(start.kind).toBe("list");
		const sibling = server({}, {});
		const { devices } = value(sibling.list(start.token));
		expect(devices).toHaveLength(2);
		expect(value(await sibling.open(mount(devices[0]?.token ?? ""))).state).toBe("open");
	});

	test("a token outlives its server, but not the lease", async () => {
		const { ctx, server } = setup();
		const lease = leaseFor(ctx, { owner: HOST_PID });
		const token = tokenOf(value(server({}, { [lease.id]: HOST_PID }).show(NOBODY, {})));
		ctx.db.deleteLeases([lease.id]);
		expect(code(await server({}, {}).open(mount(token)))).toBe("LEASE_GONE");
	});
});

describe("app calls: the token is the only authority", () => {
	test("no call works with an unknown token, and nothing starts", async () => {
		const { ctx, device, server } = setup();
		leaseFor(ctx);
		const views = server();
		expect(code(views.list("nope"))).toBe("VIEW_EXPIRED");
		expect(code(await views.open(mount("nope")))).toBe("VIEW_EXPIRED");
		expect(code(await views.frames(ask("nope", "s")))).toBe("VIEW_EXPIRED");
		expect(code(await views.input({ token: "nope", sessionId: "s", frames: [] }))).toBe("VIEW_EXPIRED");
		expect(code(await views.end({ token: "nope", sessionId: "s" }))).toBe("VIEW_EXPIRED");
		expect(device.ops).toEqual([]);
	});

	test("one view's token does not reach another view's stream", async () => {
		const { ctx, device, server } = setup({}, "own");
		const a = leaseFor(ctx);
		const b = leaseFor(ctx, { id: "SIM-2", owner: OTHER });
		const views = server();
		const mine = tokenOf(value(views.show(session(ME), { leaseId: a.id })));
		const theirs = tokenOf(value(views.show(session(OTHER), { leaseId: b.id })));
		const { sessionId } = opened(value(await views.open(mount(theirs))));
		expect(code(await views.frames(ask(mine, sessionId)))).toBe("NO_SESSION");
		const tap = [{ type: "touch", phase: "down", x: 1, y: 1 }];
		expect(code(await views.input({ token: mine, sessionId, frames: tap }))).toBe("NO_SESSION");
		expect(code(await views.end({ token: mine, sessionId }))).toBe("NO_SESSION");
		expect(device.touches).toEqual([]);
		expect(value(await views.frames(ask(theirs, sessionId))).state).toBe("live");
	});

	test("a lease that changed hands does not open with the old owner's token", async () => {
		const { ctx, server } = setup();
		const lease = leaseFor(ctx);
		const views = server();
		const token = tokenOf(value(views.show(session(ME), {})));
		ctx.db.deleteLeases([lease.id]);
		leaseFor(ctx, { owner: OTHER });
		expect(code(await views.open(mount(token)))).toBe("LEASE_GONE");
	});
});

describe("streaming", () => {
	test("pictures go in order and nothing else does; input reaches the device in order", async () => {
		const { ctx, device, server } = setup();
		leaseFor(ctx);
		const views = server();
		const token = tokenOf(value(views.show(session(ME), {})));
		const open = opened(value(await views.open(mount(token))));
		expect(open).toMatchObject({ name: "warden-iphone-1", platform: "ios" });
		device.send(keyUnit(), deltaUnit());
		const reply = value(await views.frames(ask(token, open.sessionId)));
		if (reply.state !== "live" || reply.pictures?.kind !== "units") throw new Error("no units");
		expect(reply.count).toBe(2);
		expect(reply.pictures.units.map((u) => [u.seq, u.key])).toEqual([
			[1, true],
			[2, false],
		]);
		const frames = [
			{ type: "touch", phase: "down", x: 5, y: 6 },
			{ type: "touch", phase: "up", x: 5, y: 6 },
		];
		expect(value(await views.input({ token, sessionId: open.sessionId, frames })).refused).toEqual([]);
		expect(device.touches).toEqual(["down 5,6", "up"]);
	});

	test("a refused input is named, never thrown", async () => {
		const { ctx, server } = setup();
		leaseFor(ctx);
		const views = server();
		const token = tokenOf(value(views.show(session(ME), {})));
		const { sessionId } = opened(value(await views.open(mount(token))));
		const { refused } = value(await views.input({ token, sessionId, frames: [{ type: "teleport" }] }));
		expect(refused.map((r) => r.type)).toEqual(["teleport"]);
	});

	test("the lease's end reaches the view, and its token then says the lease is gone", async () => {
		const { ctx, server } = setup();
		const lease = leaseFor(ctx);
		const views = server();
		const token = tokenOf(value(views.show(session(ME), {})));
		const { sessionId } = opened(value(await views.open(mount(token))));
		ctx.db.deleteLeases([lease.id]);
		expect(await ending(views, token, sessionId)).toEqual({ state: "lease_gone", reason: "released" });
		expect(code(await views.open(mount(token, "v2")))).toBe("LEASE_GONE");
	});

	test("stills: a labelled picture, still behind the session's lease", async () => {
		const { ctx, server } = setup();
		const lease = leaseFor(ctx);
		const views = server();
		const token = tokenOf(value(views.show(session(ME), {})));
		const { sessionId } = opened(value(await views.open({ ...mount(token), stills: true })));
		const still = value(await views.frames({ ...ask(token, sessionId), stills: true }));
		expect(still).toMatchObject({
			state: "live",
			count: 1,
			pictures: { kind: "still", mime: "image/png", data: "AQID" },
		});
		ctx.db.deleteLeases([lease.id]);
		await Bun.sleep(30);
		expect(value(await views.frames({ ...ask(token, sessionId), stills: true })).state).toBe("lease_gone");
	});

	test("says which way an iPhone's app draws itself, looking more often while the view is turned", async () => {
		const { ctx, device, server, time, looks } = setup();
		leaseFor(ctx);
		const views = server();
		const token = tokenOf(value(views.show(session(ME), {})));
		const { sessionId } = opened(value(await views.open(mount(token))));
		const poll = async (turned: boolean) => {
			device.send(keyUnit());
			const reply = value(await views.frames({ ...ask(token, sessionId), turned }));
			await Bun.sleep(1);
			return "drawn" in reply ? reply.drawn : undefined;
		};
		await poll(false);
		time.now += 1_000;
		expect(await poll(false)).toBe("portrait");
		expect(looks.count).toBe(1);
		looks.drawn = "landscape";
		time.now += 1_000;
		await poll(false);
		expect(await poll(false)).toBe("landscape");
		expect(looks.count).toBe(2);
		time.now += 500;
		await poll(true);
		expect(looks.count).toBe(3);
	});

	test("an explicit keyframe request reaches the encoder", async () => {
		const { ctx, device, server } = setup();
		leaseFor(ctx);
		const views = server();
		const token = tokenOf(value(views.show(session(ME), {})));
		const { sessionId } = opened(value(await views.open(mount(token))));
		const before = device.count("keyframe");
		device.send(keyUnit());
		await views.frames({ ...ask(token, sessionId), needKey: true });
		expect(device.count("keyframe")).toBe(before + 1);
	});

	test("closing the server stops the stream and lifts a held finger", async () => {
		const { ctx, device, server } = setup();
		leaseFor(ctx);
		const views = server();
		const token = tokenOf(value(views.show(session(ME), {})));
		const { sessionId } = opened(value(await views.open(mount(token))));
		await views.input({ token, sessionId, frames: [{ type: "touch", phase: "down", x: 1, y: 1 }] });
		await views.close();
		expect(device.touches.at(-1)).toBe("cancel");
		expect(device.count("stop")).toBe(1);
	});
});

describe("remount, resume and supersede", () => {
	test("a reloaded view opens again from the same token, also after its stream closed", async () => {
		const { ctx, server } = setup();
		leaseFor(ctx);
		const views = server();
		const token = tokenOf(value(views.show(session(ME), {})));
		const first = opened(value(await views.open(mount(token, "v1"))));
		const second = opened(value(await views.open(mount(token, "v2"))));
		expect(second.sessionId).not.toBe(first.sessionId);
		expect(await ending(views, token, first.sessionId)).toEqual({ state: "superseded" });
		value(await views.end({ token, sessionId: second.sessionId }));
		expect(value(await views.open(mount(token, "v3"))).state).toBe("open");
	});

	test("another server process of the same home answers a session's view", async () => {
		const { ctx, server } = setup();
		leaseFor(ctx);
		const token = tokenOf(value(server().show(session(ME), {})));
		const other = server();
		const { sessionId } = opened(value(await other.open(mount(token))));
		expect(value(await other.frames(ask(token, sessionId))).state).toBe("live");
	});

	test("a newer device_view wins; the older view, even remounted, waits for the user", async () => {
		const { ctx, server, time } = setup();
		leaseFor(ctx);
		const views = server();
		const old = tokenOf(value(views.show(session(ME), {})));
		const { sessionId } = opened(value(await views.open(mount(old))));
		time.now += 1_000;
		const fresh = tokenOf(value(views.show(session(ME), {})));
		time.now += 1_000;
		expect(value(await views.open(mount(fresh))).state).toBe("open");
		expect(await ending(views, old, sessionId)).toEqual({ state: "superseded" });
		expect(value(await views.open(mount(old, "remounted"))).state).toBe("superseded");
		expect(value(await views.open({ token: old, viewer: "v1", reason: "resume" })).state).toBe("superseded");
		expect(value(await views.open({ token: old, viewer: "v1", reason: "take" })).state).toBe("open");
		expect(value(await views.open(mount(fresh, "remounted"))).state).toBe("superseded");
	});

	test("resume takes the stream back only from itself", async () => {
		const { ctx, server } = setup();
		leaseFor(ctx);
		const views = server();
		const token = tokenOf(value(views.show(session(ME), {})));
		const first = opened(value(await views.open(mount(token, "v1"))));
		value(await views.end({ token, sessionId: first.sessionId }));
		expect(value(await views.open({ token, viewer: "v1", reason: "resume" })).state).toBe("open");
		expect(value(await views.open({ token, viewer: "v2", reason: "resume" })).state).toBe("superseded");
	});
});
