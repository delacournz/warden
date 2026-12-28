import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FakeRelay, startFakeRelay } from "./relay.testing";
import { dialRelay, dialUrl, RELAY_FAILED } from "./relay-dial";
import { channelCommand, runUplink, serveUplink } from "./uplink";

const CLI = join(import.meta.dir, "..", "cli.ts");
const HELLO = { version: "0.0.0-test", os: "darwin", arch: "arm64" };

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

function dialUrlOf(relay: FakeRelay): string {
	const url = dialUrl(relay.relayUrl, relay.hostId);
	if (!url.success) throw new Error(url.error);
	return url.data;
}

async function dial(relay: FakeRelay, cmd: string[]) {
	const out: string[] = [];
	const err: string[] = [];
	const decoder = new TextDecoder();
	const code = await dialRelay({
		url: dialUrlOf(relay),
		token: "user-token",
		machine: "m-laptop",
		cmd,
		out: (c) => out.push(decoder.decode(c)),
		err: (c) => err.push(decoder.decode(c)),
	});
	return { code, out: out.join(""), err: err.join("") };
}

async function online(relay: FakeRelay): Promise<void> {
	for (let i = 0; i < 100; i++) {
		const res = await fetch(`${relay.url}/v1/hosts`, { headers: { Authorization: "Bearer user-token" } });
		const [h] = (await res.json()) as { status: string }[];
		if (h?.status === "online") return;
		await Bun.sleep(50);
	}
	throw new Error("uplink never came up");
}

describe("channelCommand", () => {
	test("the relay's owner as a flag, the command line where sshd would put it", () => {
		expect(
			channelCommand(["/w"], { A: "1" }, { machineId: "m", user: "u@x" }, ["claim", "ios", "--label", "a b"])
		).toEqual({
			argv: ["/w", "__host-serve", "--relay-owner", '{"machineId":"m","user":"u@x"}'],
			env: { A: "1", SSH_ORIGINAL_COMMAND: "claim ios --label 'a b'", WARDEN_CAPACITY: "off" },
		});
	});
});

describe("relayed host (fake warden-api relay)", () => {
	test("a dial runs an allowed command on the host with its output and exit code; a refused one exits 2", async () => {
		const relay = startFakeRelay({ hostToken: "host-token", userToken: "user-token" });
		cleanups.push(() => relay.stop());
		const hostHome = mkdtempSync(join(tmpdir(), "wrelay-"));
		cleanups.push(() => rmSync(hostHome, { recursive: true, force: true }));
		const uplink = serveUplink({
			relayUrl: relay.relayUrl,
			hostToken: "host-token",
			organizationId: "org-1",
			hello: HELLO,
			env: { PATH: process.env.PATH, WARDEN_HOME: hostHome, HOME: hostHome, WARDEN_BACKGROUND: "0" },
			self: [process.execPath, CLI],
		});
		await online(relay);
		const ls = await dial(relay, ["warden", "ls", "--json"]);
		expect(ls.code).toBe(0);
		expect(JSON.parse(ls.out)).toMatchObject({ leases: [] });
		const refused = await dial(relay, ["warden", "gc", "--json"]);
		expect(refused.code).toBe(2);
		expect(refused.err).toContain("not allowed");
		relay.stop();
		expect((await uplink).kind).toBe("closed");
		expect(relay.hostFrames[0]?.t).toBe("hello");
	}, 30_000);

	test("no uplink: the dial fails like ssh (255, a relay line)", async () => {
		const relay = startFakeRelay({ hostToken: "host-token", userToken: "user-token" });
		cleanups.push(() => relay.stop());
		const r = await dial(relay, ["warden", "ls", "--json"]);
		expect(r.code).toBe(RELAY_FAILED);
		expect(r.err).toContain("relay[offline]: the runner is offline");
	});
});

describe("relay refusals (accepted, one error frame, closed: amendment A1)", () => {
	const dialAs = async (relay: FakeRelay, token: string, hostId: string) => {
		const err: string[] = [];
		const url = dialUrl(relay.relayUrl, hostId);
		if (!url.success) throw new Error(url.error);
		const code = await dialRelay({
			url: url.data,
			token,
			machine: "m-laptop",
			cmd: ["version"],
			out: () => {},
			err: (c) => err.push(new TextDecoder().decode(c)),
		});
		return { code, err: err.join("") };
	};

	test("expired session, no access, paused and a full channel table (the relay's own text) each get a line and 255", async () => {
		const relay = startFakeRelay({ hostToken: "host-token", userToken: "user-token" });
		cleanups.push(() => relay.stop());
		expect(await dialAs(relay, "old-token", "h1")).toEqual({
			code: RELAY_FAILED,
			err: "relay[session]: your session has expired: run warden login\n",
		});
		expect(await dialAs(relay, "user-token", "someone-elses")).toEqual({
			code: RELAY_FAILED,
			err: "relay[no-access]: no such runner, or you do not have access\n",
		});
		const paused = startFakeRelay({
			hostToken: "host-token",
			userToken: "user-token",
			refuseDials: { t: "error", code: "HOST_PAUSED", message: "the host is paused by an organization admin" },
		});
		cleanups.push(() => paused.stop());
		expect((await dialAs(paused, "user-token", "h1")).err).toStartWith("relay[paused]: the runner is paused");
		const full = startFakeRelay({
			hostToken: "host-token",
			userToken: "user-token",
			refuseDials: { t: "error", code: "RELAY", message: "you have 8 channels open on this host" },
		});
		cleanups.push(() => full.stop());
		expect((await dialAs(full, "user-token", "h1")).err).toBe(
			"relay[relay]: the relay: you have 8 channels open on this host\n"
		);
		const removed = startFakeRelay({
			hostToken: "host-token",
			userToken: "user-token",
			refuseDials: { t: "error", code: "HOST_ACCESS_REMOVED", message: "your access to this host was removed" },
		});
		cleanups.push(() => removed.stop());
		expect((await dialAs(removed, "user-token", "h1")).err).toBe(
			"relay[no-access]: no such runner, or you do not have access\n"
		);
		// a newer relay's code this build does not know: never a silent close, the relay's own words
		const newer = startFakeRelay({
			hostToken: "host-token",
			userToken: "user-token",
			refuseDials: '{"t":"error","code":"HOST_FUTURE","message":"the runner is being moved"}',
		});
		cleanups.push(() => newer.stop());
		expect(await dialAs(newer, "user-token", "h1")).toEqual({
			code: RELAY_FAILED,
			err: "relay[relay]: the relay: the runner is being moved\n",
		});
	});

	test("nothing listening: unreachable, retryable", async () => {
		const relay = startFakeRelay({ hostToken: "host-token", userToken: "user-token" });
		relay.stop();
		const r = await dialAs(relay, "user-token", "h1");
		expect(r.code).toBe(RELAY_FAILED);
		expect(r.err).toContain("relay[unreachable]: cannot reach the relay");
		expect(r.err).toContain("(retryable)");
	});
});

describe("__relay-dial (the real command, stdin as ctx.exec leaves it)", () => {
	const run = async (relayUrl: string, home: string) => {
		const argv = ["__relay-dial", "--api", "http://127.0.0.1:9", "--host-id", "h1", "--relay-url", relayUrl];
		const proc = Bun.spawn([process.execPath, CLI, ...argv, "--", "version", "--json"], {
			env: { PATH: process.env.PATH, HOME: home, WARDEN_HOME: home, WARDEN_TOKEN: "user-token", NO_COLOR: "1" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { stdout, stderr, code };
	};

	test("a relay restart (1012) right after open is dialled once more and the command runs", async () => {
		const home = mkdtempSync(join(tmpdir(), "wrd-"));
		cleanups.push(() => rmSync(home, { recursive: true, force: true }));
		const relay = startFakeRelay({
			hostToken: "host-token",
			userToken: "user-token",
			restartDials: 1,
			answer: () => ({ stdout: '{"version":"x"}', code: 0 }),
		});
		cleanups.push(() => relay.stop());
		const r = await run(relay.relayUrl, home);
		expect(r).toEqual({ stdout: '{"version":"x"}', stderr: "", code: 0 });
		expect(relay.dials).toHaveLength(2);

		const twice = startFakeRelay({ hostToken: "host-token", userToken: "user-token", restartDials: 2 });
		cleanups.push(() => twice.stop());
		const failed = await run(twice.relayUrl, home);
		expect(failed.code).toBe(RELAY_FAILED);
		expect(failed.stderr).toContain("relay[closed]: the relay is restarting (1012)");
		expect(twice.dials).toHaveLength(2);
	}, 20_000);
});

describe("runUplink", () => {
	test("redials after a plain close with growing backoff, stops for good on a final code (4409: replaced)", async () => {
		const codes = [1000, 1011, 4409];
		let connects = 0;
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (req, srv) => (srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
			websocket: {
				open(ws) {
					ws.close(codes[connects++] ?? 1000);
				},
				message() {},
			},
		});
		cleanups.push(() => server.stop(true));
		const sleeps: number[] = [];
		const outcome = await runUplink({
			relayUrl: `ws://127.0.0.1:${server.port}`,
			hostToken: "t",
			organizationId: "org-1",
			hello: HELLO,
			env: {},
			self: ["/w"],
			sleep: async (ms) => void sleeps.push(ms),
			random: () => 0.5,
			now: () => 0,
		});
		expect(outcome).toMatchObject({ kind: "final", code: 4409 });
		expect(connects).toBe(3);
		expect(sleeps).toEqual([1_000, 2_000]);
	});

	test("an abort ends it with 0 and no redial", async () => {
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (req, srv) => (srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
			websocket: { message() {} },
		});
		cleanups.push(() => server.stop(true));
		const stop = new AbortController();
		const done = runUplink({
			relayUrl: `ws://127.0.0.1:${server.port}`,
			hostToken: "t",
			organizationId: "org-1",
			hello: HELLO,
			env: {},
			self: ["/w"],
			signal: stop.signal,
			log: (line) => {
				if (line.endsWith("open")) stop.abort();
			},
		});
		expect(await done).toEqual({ kind: "stopped" });
	});
});
