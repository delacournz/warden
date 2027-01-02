import { afterEach, describe, expect, test } from "bun:test";
import { type TestContext, testContext } from "../testing";
import { fakeViewer } from "./launch.testing";
import {
	bunSpawnStream,
	CONNECT_TIMEOUT_MS,
	FIRST_FRAME_TIMEOUT_MS,
	runWardenSession,
	type SpawnStream,
	type WardenSessionInput,
} from "./warden-session";

let ctx: TestContext | undefined;
afterEach(() => {
	ctx?.cleanup();
	ctx = undefined;
});

function fakeStream() {
	const listeners: Array<(line: string) => void> = [];
	const stdin: string[] = [];
	let resolveExit: (code: number) => void = () => undefined;
	const exited = new Promise<number>((r) => {
		resolveExit = r;
	});
	const state = { closed: false, killed: false, argv: [] as string[] };
	const spawn: SpawnStream = (argv) => {
		state.argv = argv;
		return {
			writeLine: (line) => void stdin.push(line),
			closeStdin: () => {
				state.closed = true;
				resolveExit(0);
			},
			onLine: (l) => void listeners.push(l),
			stderrTail: () => "warden: unknown command __device-stream",
			exited,
			kill: () => {
				state.killed = true;
				resolveExit(143);
			},
		};
	};
	return {
		spawn,
		stdin,
		state,
		say: (o: object) => {
			for (const l of listeners) l(JSON.stringify(o));
		},
		exit: resolveExit,
	};
}

function setup(over: Partial<WardenSessionInput> = {}) {
	const viewer = fakeViewer();
	ctx = testContext([], { spawn: viewer.spawn, sleep: () => Promise.resolve() });
	const stream = fakeStream();
	let alive = true;
	const input: WardenSessionInput = {
		binary: "/viewer",
		firstLine: { kind: "warden", deviceId: "d1", title: "t", platform: "ios", scope: "drive", iceServers: [] },
		streamArgv: ["warden", "__device-stream", "--lease", "L1"],
		where: "this Mac",
		connectTimeoutMs: 40,
		startTimeoutMs: 400,
		leaseAlive: () => alive,
		tickMs: 5,
		spawnStream: stream.spawn,
		...over,
	};
	return { ctx, viewer, stream, input, endLease: () => (alive = false) };
}

const tick = (ms = 10) => Bun.sleep(ms);

describe("runWardenSession", () => {
	test("a stream that dies after connecting falls back with its reason instead of ending quietly", async () => {
		const t = setup();
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		t.stream.say({ t: "offer", sdp: "v=0" });
		t.viewer.say({ event: "signal", data: { t: "answer", sdp: "a" } });
		t.stream.say({ t: "state", state: "connected" });
		await tick();
		t.stream.exit(1);
		const result = await run;
		expect(result).toMatchObject({ kind: "fallback" });
		if (result.kind === "fallback") expect(result.reason).toContain("the stream on this Mac ended (exit 1");
	});

	test("marks ready and the first frame when the viewer says so, not on the next tick", async () => {
		const t = setup({ tickMs: 60_000 });
		let atConnect: Record<string, number | undefined> = {};
		const run = runWardenSession(t.ctx, { ...t.input, onConnected: (p) => (atConnect = p) });
		await tick();
		t.viewer.say({ event: "ready" });
		t.stream.say({ t: "offer", sdp: "v=0" });
		t.viewer.say({ event: "signal", data: { t: "answer", sdp: "a" } });
		t.stream.say({ t: "state", state: "connected" });
		t.viewer.say({ event: "streaming" });
		await tick();
		t.viewer.say({ event: "closed", reason: "window" });
		t.viewer.exit(0);
		const result = await run;
		expect(atConnect.ready).toBeNumber();
		expect(result.phases.firstFrame).toBeNumber();
	});

	test("pipes the publisher to the viewer and the viewer's signals to the stream; window close ends it", async () => {
		const t = setup({ configLine: '{"t":"config","iceServers":[]}' });
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		expect(t.viewer.stdin[0]).toMatchObject({ kind: "warden", deviceId: "d1" });
		t.stream.say({ t: "offer", sdp: "v=0" });
		t.viewer.say({ event: "ready" });
		t.viewer.say({ event: "signal", data: { t: "answer", sdp: "a" } });
		t.stream.say({ t: "state", state: "connected" });
		await tick(60);
		t.viewer.say({ event: "closed", reason: "window" });
		t.viewer.exit(0);
		const result = await run;
		expect(result.kind).toBe("closed");
		expect(result.phases.connected).toBeGreaterThanOrEqual(0);
		expect(t.viewer.stdin.slice(1).map((l) => l.t)).toEqual(["offer", "state"]);
		expect(t.stream.stdin).toEqual(['{"t":"config","iceServers":[]}', '{"t":"answer","sdp":"a"}', '{"t":"close"}']);
		expect(t.stream.state.closed).toBe(true);
	});

	test("the close prompt's answer comes back with the close; a viewer without the prompt gives none", async () => {
		for (const [release, choice] of [
			[true, "shutdown"],
			[false, "keep"],
			[undefined, undefined],
		] as const) {
			const t = setup();
			const run = runWardenSession(t.ctx, t.input);
			await tick();
			if (release !== undefined) t.viewer.say({ event: "close", release });
			t.viewer.say({ event: "closed", reason: "window" });
			t.viewer.exit(0);
			const result = await run;
			expect(result.kind).toBe("closed");
			if (result.kind === "closed") expect(result.choice).toBe(choice);
			t.ctx.cleanup();
		}
	});

	test("a viewer that crashes after connecting is viewer_failed, not a window close", async () => {
		const t = setup();
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		t.stream.say({ t: "offer", sdp: "v=0" });
		t.viewer.say({ event: "signal", data: { t: "answer", sdp: "a" } });
		t.stream.say({ t: "state", state: "connected" });
		await tick();
		t.viewer.exit(1);
		const result = await run;
		expect(result).toMatchObject({ kind: "viewer_failed", reason: "the viewer exited with code 1" });
	});

	test("an error event after connecting is viewer_failed even on exit 0, with its message", async () => {
		const t = setup();
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		t.stream.say({ t: "offer", sdp: "v=0" });
		t.viewer.say({ event: "signal", data: { t: "answer", sdp: "a" } });
		t.stream.say({ t: "state", state: "connected" });
		await tick();
		t.viewer.say({ event: "error", message: "WebView2 crashed" });
		t.viewer.exit(0);
		const result = await run;
		expect(result).toMatchObject({ kind: "viewer_failed", reason: "the viewer exited with code 0: WebView2 crashed" });
	});

	const connect = async (t: ReturnType<typeof setup>) => {
		t.stream.say({ t: "offer", sdp: "v=0" });
		t.viewer.say({ event: "signal", data: { t: "answer", sdp: "a" } });
		t.stream.say({ t: "state", state: "connected" });
		await tick();
	};

	test("another view taking the window over (closed: superseded) is superseded, not a window close", async () => {
		const t = setup();
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		await connect(t);
		t.viewer.say({ event: "closed", reason: "superseded" });
		t.viewer.exit(0);
		expect((await run).kind).toBe("superseded");
	});

	test("exit 0 with no closed event (the host died after the window opened) is viewer_failed", async () => {
		const t = setup();
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		await connect(t);
		t.viewer.exit(0);
		expect(await run).toMatchObject({
			kind: "viewer_failed",
			reason: "the viewer's window went away without being closed",
		});
	});

	test("no connected within the connect timeout after the answer → fallback naming where", async () => {
		const t = setup();
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		t.stream.say({ t: "offer", sdp: "v=0" });
		t.viewer.say({ event: "signal", data: { t: "answer", sdp: "a" } });
		const result = await run;
		expect(result).toMatchObject({ kind: "fallback", reason: "no direct path to this Mac in 0.04 s" });
		expect(t.viewer.stdinClosed()).toBe(true);
	});

	test("no answer before the start timeout → fallback", async () => {
		const t = setup({ startTimeoutMs: 30 });
		const result = await runWardenSession(t.ctx, t.input);
		expect(result).toMatchObject({ kind: "fallback", reason: "the stream on this Mac did not start in 0.03 s" });
	});

	test("an error line before connecting (UNSUPPORTED) → fallback with its message", async () => {
		const t = setup();
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		t.stream.say({ t: "error", code: "UNSUPPORTED", message: "physical iPhone" });
		expect(await run).toMatchObject({ kind: "fallback", reason: "physical iPhone" });
	});

	test("a full device (VIEWERS) is refused, never a fallback to the page", async () => {
		const t = setup();
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		t.stream.say({ t: "error", code: "VIEWERS", message: "5 viewers are already watching" });
		t.stream.exit(2);
		expect(await run).toMatchObject({ kind: "refused", reason: "5 viewers are already watching" });
	});

	test("a stream that dies because the lease was released is lease_gone, not a fallback", async () => {
		const t = setup({ tickMs: 60_000 });
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		await connect(t);
		t.endLease();
		t.stream.exit(1);
		expect((await run).kind).toBe("lease_gone");
	});

	test("the host ending the lease mid-view (a LEASE line) is lease_gone, though this machine's copy lives on", async () => {
		const t = setup();
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		await connect(t);
		t.stream.say({ t: "error", code: "LEASE", message: "no lease R1: the stream is closed" });
		t.stream.exit(2);
		expect((await run).kind).toBe("lease_gone");
	});

	test("a stream that exits before connecting (old host warden) → fallback with its stderr", async () => {
		const t = setup({ where: "mini" });
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		t.stream.exit(1);
		const result = await run;
		expect(result.kind).toBe("fallback");
		expect(result.kind === "fallback" && result.reason).toContain("unknown command __device-stream");
	});

	test("the viewer refusing to open → fallback", async () => {
		const t = setup();
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		t.viewer.say({ event: "error", message: "the Warden desktop app does not support Linux yet" });
		t.viewer.exit(1);
		expect(await run).toMatchObject({ kind: "fallback", reason: expect.stringContaining("does not support Linux") });
	});

	test("Ctrl-C stops it; a lease that ends is lease_gone", async () => {
		const stop = new AbortController();
		const a = setup({ signal: stop.signal });
		const run = runWardenSession(a.ctx, a.input);
		await tick();
		stop.abort();
		expect((await run).kind).toBe("stopped");
		ctx?.cleanup();

		const b = setup();
		const run2 = runWardenSession(b.ctx, b.input);
		b.stream.say({ t: "state", state: "connected" });
		b.endLease();
		expect((await run2).kind).toBe("lease_gone");
	});
});

describe("runWardenSession: a publisher that connects and sends no video", () => {
	async function connected(over: Partial<WardenSessionInput> = {}) {
		const t = setup({ firstFrameTimeoutMs: 40, ...over });
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		t.viewer.say({ event: "signal", data: { t: "answer", sdp: "a" } });
		t.stream.say({ t: "state", state: "connected" });
		return { ...t, run };
	}

	test("falls back once the timeout passes, naming where it ran", async () => {
		const t = await connected({ where: "tux" });
		t.stream.say({ t: "stats", unitsSent: 0 });
		const result = await t.run;
		expect(result.kind).toBe("fallback");
		expect(result.kind === "fallback" && result.reason).toBe("no video from tux in 0.04 s");
	});

	test.each([
		[
			"the publisher's stats count a unit",
			(t: Awaited<ReturnType<typeof connected>>) => {
				t.stream.say({ t: "stats", unitsSent: 1 });
			},
		],
		[
			"the viewer is playing",
			(t: Awaited<ReturnType<typeof connected>>) => {
				t.viewer.say({ event: "streaming" });
			},
		],
	])("%s: the view stays live past the timeout", async (_what, frame) => {
		const stop = new AbortController();
		const t = await connected({ signal: stop.signal });
		frame(t);
		await tick(80);
		stop.abort();
		expect((await t.run).kind).toBe("stopped");
	});

	test("the wait is as long as the connect wait", () => {
		expect(FIRST_FRAME_TIMEOUT_MS).toBe(CONNECT_TIMEOUT_MS);
	});
});

describe("runWardenSession: the stream's error code", () => {
	test("an error line before it connected carries its code", async () => {
		const t = setup();
		const run = runWardenSession(t.ctx, t.input);
		await tick();
		t.stream.say({ t: "error", code: "UNSUPPORTED", message: "live video is not available on a Linux host yet" });
		t.stream.exit(2);
		expect(await run).toMatchObject({
			kind: "fallback",
			code: "UNSUPPORTED",
			reason: "live video is not available on a Linux host yet",
		});
	});
});

describe("bunSpawnStream", () => {
	test("reports the exit only once the last line was read (a LEASE line right before it decides the view's end)", async () => {
		const seen: string[] = [];
		const proc = bunSpawnStream(["/bin/sh", "-c", "(sleep 0.2; echo last) & exit 2"], { PATH: "/usr/bin:/bin" });
		proc.onLine((line) => seen.push(line));
		expect(await proc.exited).toBe(2);
		expect(seen).toEqual(["last"]);
	});
});
