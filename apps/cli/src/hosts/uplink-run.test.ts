import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { Store } from "@delacour/warden-core/store";
import type { Owner, Resource } from "@delacour/warden-core/types";
import { type TestContext, testContext } from "../testing";
import { readActivity } from "./activity-log";
import { saveEnrollment, uplinkTokenPath } from "./enroll-store";
import { encodeControl, RELAY_CLOSE } from "./relay-protocol";
import { clearEarlierBoots, hostToken, uplinkGoldens, uplinkHost, uplinkTarget } from "./uplink-run";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

function ctx(): TestContext {
	const c = testContext([]);
	ctxs.push(c);
	return c;
}

function enroll(c: TestContext, relayUrl = "wss://relay.example"): string {
	saveEnrollment(c, { hostId: "h1", organizationId: "org-1", apiUrl: "https://api.example", relayUrl, enrolledAt: 1 });
	const file = uplinkTokenPath(c.env);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "whc_test\n");
	return file;
}

describe("uplinkTarget", () => {
	test("not enrolled: a clear error naming warden host enroll", () => {
		const t = uplinkTarget(ctx(), {});
		expect(t.success ? "" : t.error).toContain("warden host enroll");
	});

	test("enrolled: the relay, org and credential from the enrollment", () => {
		const c = ctx();
		enroll(c);
		expect(uplinkTarget(c, {})).toEqual({
			success: true,
			data: { relayUrl: "wss://relay.example", organizationId: "org-1", hostToken: "whc_test" },
		});
	});

	test("--token-file overrides where the credential is read", () => {
		const c = ctx();
		enroll(c);
		const other = `${uplinkTokenPath(c.env)}.other`;
		writeFileSync(other, "whc_other");
		const t = uplinkTarget(c, { tokenFile: other });
		expect(t.success && t.data.hostToken).toBe("whc_other");
	});

	test("WARDEN_API_URL and WARDEN_HOST_TOKEN never move the service's dial off the pinned relay", () => {
		const c = ctx();
		const file = enroll(c);
		Object.assign(c.env, { WARDEN_API_URL: "https://elsewhere.test", WARDEN_HOST_TOKEN: "whc_env" });
		const pinned = { relayUrl: "wss://relay.example", organizationId: "org-1", hostToken: "whc_test" };
		expect(uplinkTarget(c, { tokenFile: file })).toEqual({ success: true, data: pinned });
		expect(uplinkTarget(c, {})).toEqual({ success: true, data: pinned });
	});

	test("a pin with a plain http relay never dials (the pin reads as not enrolled)", () => {
		const c = ctx();
		enroll(c, "ws://evil.example");
		expect(uplinkTarget(c, {}).success).toBe(false);
	});
});

describe("uplinkGoldens", () => {
	const updater = { installing: () => false, ready: () => false };

	test("a Mac builds goldens; Linux and Windows cannot", () => {
		expect(uplinkGoldens(ctx(), updater, "darwin")).toBeDefined();
		expect(uplinkGoldens(ctx(), updater, "linux")).toBeUndefined();
		expect(uplinkGoldens(ctx(), updater, "win32")).toBeUndefined();
	});

	test("not where claims do not use them", () => {
		const c = ctx();
		c.env.WARDEN_GOLDEN = "0";
		expect(uplinkGoldens(c, updater, "darwin")).toBeUndefined();
	});
});

describe("hostToken", () => {
	test("empty or missing file: an error that never prints a token", () => {
		const c = ctx();
		const file = enroll(c);
		writeFileSync(file, "  \n");
		const empty = hostToken(file);
		expect(empty.success ? "" : empty.error).toContain("empty");
		const missing = hostToken(`${file}.nope`);
		expect(missing.success ? "" : missing.error).toContain("ENOENT");
	});
});

describe("uplinkHost", () => {
	test("not enrolled: exit 0 (the LaunchAgent does not restart it) with one line naming the fix", async () => {
		const c = ctx();
		expect(await uplinkHost(c, {})).toBe(0);
		const lines = c.stderr.filter((l) => l.trim() !== "");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("not starting");
		expect(lines[0]).toContain("warden host enroll");
		expect(readActivity(c.env).entries).toMatchObject([
			{ kind: "uplink", text: expect.stringContaining("not starting") },
		]);
	});

	test("an unreadable or empty credential: exit 0 with one line, the credential never printed", async () => {
		const c = ctx();
		enroll(c);
		expect(await uplinkHost(c, { tokenFile: `${c.env.WARDEN_HOME}/missing-token` })).toBe(0);
		const empty = ctx();
		const file = enroll(empty);
		writeFileSync(file, "\n");
		expect(await uplinkHost(empty, {})).toBe(0);
		for (const t of [c, empty]) {
			const lines = t.stderr.filter((l) => l.trim() !== "");
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("not starting");
			// enroll refuses while the old enrollment is here: unenroll first
			expect(lines[0]).toContain("warden host unenroll, then warden host enroll");
		}
	});

	test.each([
		{
			name: "a revoked credential",
			end: (ws: Bun.ServerWebSocket) => ws.close(RELAY_CLOSE.tokenRevoked),
			text: `uplink closed for good (${RELAY_CLOSE.tokenRevoked})`,
		},
		{
			name: "a relay that is too old",
			end: (ws: Bun.ServerWebSocket) => {
				ws.send(encodeControl({ t: "hello", proto: 1, version: "0", os: "linux", arch: "x64", caps: [] }));
			},
			text: "the relay speaks protocol 1",
		},
	])("$name ends the uplink: the reason is in host logs once", async ({ end, text }) => {
		const c = ctx();
		const relay = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("no", { status: 400 })),
			websocket: { open: end, message: () => undefined },
		});
		try {
			enroll(c, `ws://127.0.0.1:${relay.port}`);
			expect(await uplinkHost(c, {})).toBe(0);
			const lines = readActivity(c.env).entries.flatMap((e) => (e.kind === "uplink" ? [e.text] : []));
			expect(lines.filter((l) => l.includes(text))).toHaveLength(1);
			expect(lines.at(-1)).toContain(text);
		} finally {
			relay.stop(true);
		}
	});
});

describe("a runner starting after a reboot", () => {
	const owner: Owner = { kind: "host", machineId: "m1", user: "u1" };
	const port = (n: number) => ({ resource: { kind: "port", port: n } as const, owner, ttlMs: 60_000 });
	const before = (c: TestContext) => new Store(c.db.db, () => "bootsession:before");

	test("clears the earlier boot's leases and logs how many; this boot's stay, expired ones too", () => {
		const c = ctx();
		before(c).insertLease(port(1), c.now());
		before(c).insertLease(port(2), c.now());
		// restarted by its supervisor on a live machine: work in progress, and a holder that has gone quiet
		const running = c.db.insertLease(port(3), c.now());
		const quiet = c.db.insertLease({ ...port(4), pid: 999_999 }, 0);
		expect(clearEarlierBoots(c)).toBe(2);
		expect(
			c.db
				.listLeases()
				.map((l) => l.id)
				.sort()
		).toEqual([running.id, quiet.id].sort());
		expect(c.stderr.join("\n")).toContain("cleared 2 leases from before this machine restarted");
	});

	test("keeps its leases on other machines' devices: those did not restart", () => {
		const c = ctx();
		const take = (resource: Resource) => before(c).insertLease({ resource, owner, ttlMs: 60_000 }, c.now()).id;
		const kept = [
			take({ kind: "host-device", host: "mac", remoteLeaseId: "R1", platform: "ios", id: "U1", name: "iphone-1" }),
			take({ kind: "remote-device", platform: "ios", id: "rd1", name: "iphone-17" }),
		];
		take({ kind: "device", platform: "ios", id: "U2", name: "warden-iphone-2" });
		expect(clearEarlierBoots(c)).toBe(1);
		expect(
			c.db
				.listLeases()
				.map((l) => l.id)
				.sort()
		).toEqual(kept.sort());
	});

	test("the uplink releases expired leases on other machines' devices there, and dials without waiting for it", async () => {
		const c = ctx();
		const asked: string[][] = [];
		const releasing = Promise.withResolvers<void>();
		c.exec = async (cmd) => {
			if (cmd[0] !== "ssh") return { exitCode: 0, stdout: "", stderr: "" };
			asked.push(cmd.slice(cmd.indexOf("--") + 2));
			releasing.resolve();
			return new Promise<never>(() => undefined);
		};
		putHost(c.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
		const far = (id: string, at: number) => {
			const resource: Resource = {
				kind: "host-device",
				host: "mac",
				remoteLeaseId: id,
				platform: "ios",
				id: `U-${id}`,
				name: id,
			};
			return c.db.insertLease({ resource, owner, ttlMs: 60_000 }, at);
		};
		far("R1", 0);
		const live = far("R2", c.now());
		const relay = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			// the release loads its code on first use: stop only once it is under way (it never ends here)
			fetch: async () => {
				await releasing.promise;
				process.emit("SIGTERM");
				return new Response("no", { status: 503 });
			},
		});
		try {
			enroll(c, `ws://127.0.0.1:${relay.port}`);
			expect(await uplinkHost(c, {})).toBe(0);
			expect(asked).toEqual([["release", "R1", "--json", "--shutdown"]]);
			expect(c.db.listLeases().map((l) => l.id)).toEqual([live.id]);
		} finally {
			relay.stop(true);
		}
	});

	test("nothing to clear: says so", () => {
		const c = ctx();
		c.db.insertLease(port(1), c.now());
		expect(clearEarlierBoots(c)).toBe(0);
		expect(c.stderr.join("\n")).toContain("cleared 0 leases");
		expect(c.db.listLeases()).toHaveLength(1);
	});

	test("the uplink clears them before it dials the relay", async () => {
		const c = ctx();
		const left: number[] = [];
		const relay = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => {
				left.push(c.db.listLeases().length);
				process.emit("SIGTERM");
				return new Response("no", { status: 503 });
			},
		});
		try {
			enroll(c, `ws://127.0.0.1:${relay.port}`);
			before(c).insertLease(port(1), c.now());
			const running = c.db.insertLease(port(2), c.now());
			expect(await uplinkHost(c, {})).toBe(0);
			expect(left[0]).toBe(1);
			expect(c.db.listLeases().map((l) => l.id)).toEqual([running.id]);
		} finally {
			relay.stop(true);
		}
	});
});
