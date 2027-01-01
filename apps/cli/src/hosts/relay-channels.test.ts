import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Exec } from "@delacour/warden-core/exec";
import { type HostRecord, putHost } from "@delacour/warden-core/hosts/registry";
import { openStore } from "@delacour/warden-core/store";
import { DEVICE_LOG_MAX_BYTES, deviceLogReplySchema } from "@delacour/warden-e2e/devtools/device-log";
import { stdioTransport } from "@delacour/warden-e2e/driver/ios/simd-transport";
import { connectRemoteDriver } from "@delacour/warden-e2e/driver/remote/remote-client";
import { type TestContext, testContext } from "../testing";
import { type FakeRelay, startFakeRelay } from "./relay.testing";
import { STUCK_TEXT, TICK_MS, TICKS } from "./relay-host.testing";
import { RELAY_LIMITS } from "./relay-protocol";
import { laptopMachineId } from "./setup";
import { relayArgv } from "./ssh";
import { serveUplink } from "./uplink";
import { treeHash, uploadToHost } from "./upload";

/**
 * What one short command (`relay.test.ts`) does not reach: a payload of many frames, and a channel that stays open.
 * Fake relay, real uplink, real `__relay-dial` and `__host-serve`; the host's device side is `relay-host.testing.ts`.
 */

const CLI = join(import.meta.dir, "..", "cli.ts");
const HOST_WARDEN = join(import.meta.dir, "relay-host.testing.ts");
const USER = "me@example.com";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

function scratch(): TestContext {
	const ctx = testContext([]);
	cleanups.push(() => ctx.cleanup());
	return ctx;
}

type Rig = {
	relay: FakeRelay;
	laptop: TestContext;
	record: HostRecord;
	hostHome: string;
	/** what the laptop's child processes run with: its own temp home, the fake session, nothing of this machine's */
	env: Record<string, string | undefined>;
	events: () => string[];
};

/** A fake relay with a real uplink on it, and a laptop that has the runner recorded as `mini`. */
async function rig(): Promise<Rig> {
	const relay = startFakeRelay({ hostToken: "host-token", userToken: "user-token", user: USER });
	const host = scratch();
	const laptop = scratch();
	const hostHome = host.cwd;
	// only `tar` (`__host-recv` unpacks with it): the runner reaches no xcrun or adb
	const bin = join(hostHome, "bin");
	mkdirSync(bin);
	symlinkSync(Bun.which("tar") ?? "/usr/bin/tar", join(bin, "tar"));
	const eventsFile = join(hostHome, "events.log");
	const stop = new AbortController();
	const uplink = serveUplink({
		relayUrl: relay.relayUrl,
		hostToken: "host-token",
		organizationId: "org-1",
		hello: { version: "0.0.0-test", os: "darwin", arch: "arm64" },
		env: {
			PATH: bin,
			HOME: hostHome,
			WARDEN_HOME: hostHome,
			WARDEN_BACKGROUND: "0",
			WARDEN_TELEMETRY_DISABLED: "1",
			WARDEN_TEST_EVENTS: eventsFile,
		},
		self: [process.execPath, HOST_WARDEN],
		signal: stop.signal,
	});
	cleanups.push(async () => {
		stop.abort();
		await uplink;
		relay.stop();
	});
	for (let i = 0; !relay.hostFrames.some((f) => f.t === "hello"); i++) {
		if (i === 200) throw new Error("uplink never came up");
		await Bun.sleep(10);
	}
	const env = {
		...laptop.env,
		PATH: process.env.PATH,
		WARDEN_TOKEN: "user-token",
		WARDEN_TELEMETRY_DISABLED: "1",
		NO_COLOR: "1",
	};
	const record: HostRecord = {
		name: "mini",
		ssh: { hostname: "relay" },
		relay: { apiUrl: relay.url, hostId: relay.hostId, relayUrl: relay.relayUrl },
		addedAt: 1,
	};
	putHost(laptop.db, record);
	const events = () => (existsSync(eventsFile) ? readFileSync(eventsFile, "utf8").split("\n").filter(Boolean) : []);
	return { relay, laptop, record, hostHome, env, events };
}

/** A device lease on the runner, owned by what the relay will say this laptop is. */
function hostLease(r: Rig): string {
	const store = openStore(join(r.hostHome, "warden.db"));
	const lease = store.insertLease(
		{
			resource: { kind: "device", platform: "ios", id: "SIM-1", name: "warden-iphone-1" },
			owner: { kind: "host", machineId: laptopMachineId(r.laptop), user: USER, org: "org-1" },
			ttlMs: 600_000,
		},
		Date.now()
	);
	store.close();
	return lease.id;
}

/** What ssh would be for `warden <args>` on the runner. Under `bun test` "this warden" is the test file, so name the CLI. */
const dialArgv = (r: Rig, args: string[]) => relayArgv(r.record, ["warden", ...args], [process.execPath, CLI]);

const viaCli = (argv: readonly string[]) => argv.map((word) => (word === Bun.main ? CLI : word));

function spawnDialer(r: Rig, argv: readonly string[]) {
	const proc = Bun.spawn([...argv], { env: r.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	cleanups.push(() => proc.kill("SIGKILL"));
	return proc;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function until(what: string, done: () => boolean, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(10);
	}
}

/** `__driver-serve` for `lease` over the relay, and how its dialer exits. */
async function connectDriver(r: Rig, lease: string) {
	let exited: Promise<number> | undefined;
	let kill = () => {};
	const connected = await connectRemoteDriver({
		transport: stdioTransport({
			cmd: dialArgv(r, ["__driver-serve", "--lease", lease]),
			// the exit code is what is checked: on a busy machine a clean close can outlast the default 1.5 s and be killed
			graceMs: 10_000,
			spawn: (cmd) => {
				const proc = spawnDialer(r, cmd);
				exited = proc.exited;
				kill = () => proc.kill("SIGKILL");
				return {
					write: (data) => {
						proc.stdin.write(data);
						proc.stdin.flush();
					},
					end: () => void proc.stdin.end(),
					stdout: proc.stdout,
					stderr: proc.stderr,
					exited: proc.exited,
					kill: () => proc.kill(),
				};
			},
		}),
		label: "relay",
		readyTimeoutMs: 10_000,
	});
	if (!connected.success) throw new Error(connected.error.message);
	return { client: connected.data, exited, kill };
}

/** The pid of the process the runner served `command` with. */
const hostPid = (r: Rig, command: string) =>
	Number(
		r
			.events()
			.find((e) => e.startsWith(`pid ${command} `))
			?.split(" ")[2]
	);

const exitFrames = (relay: FakeRelay) => relay.hostFrames.filter((f) => f.t === "exit");

describe("relayed host channels (fake relay, real uplink)", () => {
	test("an upload of many frames lands byte for byte, and a second send skips it", async () => {
		const r = await rig();
		const app = join(r.laptop.cwd, "Demo.app");
		mkdirSync(join(app, "assets"), { recursive: true });
		writeFileSync(join(app, "Demo"), randomBytes(3 * RELAY_LIMITS.maxFrameBytes));
		chmodSync(join(app, "Demo"), 0o755);
		writeFileSync(join(app, "assets", "blob.bin"), randomBytes(RELAY_LIMITS.maxFrameBytes));

		r.laptop.env = r.env;
		const exec: Exec = async (cmd) => {
			const proc = spawnDialer(r, viaCli(cmd));
			proc.stdin.end();
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { stdout, stderr, exitCode };
		};
		r.laptop.exec = exec;
		let sends = 0;
		const upload = async (argv: readonly string[], file: string) => {
			sends++;
			const proc = Bun.spawn(viaCli(argv), { env: r.env, stdin: Bun.file(file), stdout: "pipe", stderr: "pipe" });
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { stdout, stderr, exitCode };
		};

		const hash = await treeHash(app);
		const sent = await uploadToHost(r.laptop, "mini", app, { upload });
		expect(sent).toEqual({ success: true, data: join(r.hostHome, "uploads", hash, "Demo.app") });
		if (!sent.success) return;
		expect(await treeHash(sent.data)).toBe(hash);

		const stdin = r.relay.dataFrames.filter((f) => f.from === "dial");
		expect(stdin.length).toBeGreaterThan(4);
		expect(stdin.reduce((sum, f) => sum + f.bytes, 0)).toBeGreaterThan(4 * RELAY_LIMITS.maxFrameBytes);
		expect(Math.max(...stdin.map((f) => f.bytes))).toBeLessThanOrEqual(RELAY_LIMITS.maxFrameBytes);

		expect(await uploadToHost(r.laptop, "mini", app, { upload })).toEqual(sent);
		expect(sends).toBe(1);
		expect(r.relay.dials.map((cmd) => [cmd[1], cmd.includes("--check")])).toEqual([
			["__host-recv", true],
			["__host-recv", false],
			["__host-recv", true],
		]);
	}, 20_000);

	test("__driver-serve answers 200 requests on one channel, and a clean close ends it with 0", async () => {
		const r = await rig();
		const lease = hostLease(r);
		const { client, exited } = await connectDriver(r, lease);
		const remote = client.driver();
		expect(remote.id).toBe("SIM-1");
		// 100 writes each read back: a lost, repeated or reordered frame shows as the wrong text
		for (let i = 0; i < 100; i++) {
			expect(await remote.clipboard(`message ${i}`)).toMatchObject({ success: true });
			expect(await remote.clipboard()).toEqual({ success: true, data: `message ${i}` });
		}
		expect(exitFrames(r.relay)).toEqual([]);

		await client.close();
		expect(await exited).toBe(0);
		expect(exitFrames(r.relay)).toEqual([{ t: "exit", ch: 1, code: 0 }]);
		expect(r.relay.dials).toHaveLength(1);
	}, 20_000);

	test("a laptop that is killed while driving still ends the host process, its driver closed", async () => {
		const r = await rig();
		const { client, exited, kill } = await connectDriver(r, hostLease(r));
		expect(await client.driver().clipboard("hi")).toMatchObject({ success: true });
		const pid = hostPid(r, "__driver-serve");
		expect(alive(pid)).toBe(true);
		kill();
		await exited;
		await until("the host process to exit", () => !alive(pid));
		expect(r.events()).toContain("driver closed");
	}, 20_000);

	test("a laptop that is killed with an op still running has its driver closed before the runner gives up on it", async () => {
		const r = await rig();
		const { client, exited, kill } = await connectDriver(r, hostLease(r));
		const stuck = client.driver().clipboard(STUCK_TEXT);
		await until("the op to start", () => r.events().includes("op stuck"));
		const pid = hostPid(r, "__driver-serve");
		kill();
		await exited;
		expect(await stuck).toMatchObject({ success: false });
		await until("the host process to exit", () => !alive(pid), 10_000);
		expect(r.events()).toContain("driver closed");
	}, 20_000);

	test("a log window at its cap crosses whole, no frame over the relay's limit", async () => {
		const r = await rig();
		const connected = await connectDriver(r, hostLease(r));
		const answered = await connected.client.driver().deviceLog({ app: "com.demo", lastMs: 1000 });
		if (!answered.success) throw new Error(answered.error.message);
		const reply = deviceLogReplySchema.parse(answered.data);
		const texts = [reply.log ?? "", ...reply.reports.map((report) => report.text)];
		expect(reply.reports.map((report) => report.name)).toEqual(["Demo-1.ips"]);
		expect(texts.reduce((sum, text) => sum + text.length, 0)).toBeGreaterThan(DEVICE_LOG_MAX_BYTES - 1000);

		const sizes = r.relay.dataFrames.filter((f) => f.from === "host").map((f) => f.bytes);
		expect(sizes.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(DEVICE_LOG_MAX_BYTES);
		expect(Math.max(...sizes)).toBeLessThanOrEqual(RELAY_LIMITS.maxFrameBytes);
		await connected.client.close();
		expect(await connected.exited).toBe(0);
	}, 20_000);

	/** A `__device-stream` dial, read line by line as it arrives. */
	async function openStream(r: Rig) {
		const proc = spawnDialer(r, dialArgv(r, ["__device-stream", "--lease", hostLease(r)]));
		const lines: { t: string; seq?: number; line?: string; at: number }[] = [];
		const read = (async () => {
			const decoder = new TextDecoder();
			let pending = "";
			for await (const chunk of proc.stdout) {
				pending += decoder.decode(chunk, { stream: true });
				const whole = pending.split("\n");
				pending = whole.pop() ?? "";
				for (const line of whole) lines.push({ ...(JSON.parse(line) as { t: string }), at: Date.now() });
			}
		})();
		await until("the stream's last tick", () => lines.filter((l) => l.t === "tick").length === TICKS, 10_000);
		const ticks = lines.filter((l) => l.t === "tick");
		expect(ticks.map((l) => l.seq)).toEqual(Array.from({ length: TICKS }, (_, i) => i));
		// delivered as they were written, not held until the channel ended
		expect((ticks.at(-1)?.at ?? 0) - (ticks[0]?.at ?? 0)).toBeGreaterThan((TICKS * TICK_MS) / 2);
		proc.stdin.write('{"t":"answer","sdp":"x"}\n');
		await proc.stdin.flush();
		await until("the echo", () => lines.some((l) => l.t === "echo"));
		expect(lines.find((l) => l.t === "echo")?.line).toBe('{"t":"answer","sdp":"x"}');
		const pid = hostPid(r, "__device-stream");
		expect(alive(pid)).toBe(true);
		return { proc, read, pid };
	}

	test("__device-stream lines arrive in order as sent; closing the laptop's stdin ends the host process", async () => {
		const r = await rig();
		const s = await openStream(r);
		await s.proc.stdin.end();
		expect(await s.proc.exited).toBe(0);
		await s.read;
		await until("the host process to exit", () => !alive(s.pid));
		expect(r.events()).toContain("stream stopped");
		expect(exitFrames(r.relay)).toEqual([{ t: "exit", ch: 1, code: 0 }]);
	}, 20_000);

	test("a laptop that is killed mid-stream still ends the host process, its stream stopped", async () => {
		const r = await rig();
		const s = await openStream(r);
		s.proc.kill("SIGKILL");
		await s.proc.exited;
		await until("the host process to exit", () => !alive(s.pid));
		expect(r.events()).toContain("stream stopped");
	}, 20_000);
});
