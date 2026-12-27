import { afterEach, describe, expect, test } from "bun:test";
import { deltaUnit, fakeDevice, keyUnit, leaseFor, OTHER } from "../embed/sessions.testing";
import { type TestContext, testContext } from "../testing";
import { createStreamCommand, type StreamDeps } from "./stream";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const enc = new TextEncoder();
const TAP = ["down", "up"].map((phase) => ({ t: "input", frame: { type: "touch", phase, x: 5, y: 6 } }));

function setup(opts: { argv?: string[]; owner?: typeof OTHER; encoder?: "device" | "own" } = {}) {
	const ctx = testContext([]);
	ctx.env.WARDEN_SESSION_ID = "me";
	ctxs.push(ctx);
	const lease = leaseFor(ctx, opts.owner ? { owner: opts.owner } : {});
	ctx.argv = [lease.id, ...(opts.argv ?? [])];
	const device = fakeDevice(opts.encoder);
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const input = new ReadableStream<Uint8Array>({
		start: (c) => {
			controller = c;
		},
	});
	const lines: Array<Record<string, unknown>> = [];
	const out = {
		write: (line: string) => void lines.push(JSON.parse(line)),
		drained: () => Promise.resolve(),
		backlogged: () => false,
	};
	let gone: () => void = () => undefined;
	const deps: StreamDeps = {
		embed: device.deps,
		input: () => input,
		out,
		onOutputGone: (stop) => {
			gone = stop;
		},
	};
	const until = async (seen: () => boolean) => {
		for (let i = 0; i < 200 && !seen(); i++) await Bun.sleep(5);
		if (!seen()) throw new Error(`never seen; got ${JSON.stringify(lines)}`);
	};
	return {
		ctx,
		lease,
		device,
		lines,
		deps,
		out,
		say: (...messages: unknown[]) => {
			for (const m of messages) controller.enqueue(enc.encode(typeof m === "string" ? m : `${JSON.stringify(m)}\n`));
		},
		eof: () => controller.close(),
		breakOutput: () => gone(),
		run: () => createStreamCommand(deps).run(ctx),
		until,
		started: () => until(() => lines.some((l) => l.t === "hello")),
		release: () => ctx.db.deleteLeases([lease.id], { type: "released", now: ctx.now() }),
	};
}

describe("warden stream", () => {
	test("hello, then units from a key on; closing stdin ends it and stops the encoder", async () => {
		const s = setup();
		const run = s.run();
		await s.started();
		s.device.send(deltaUnit(), keyUnit(), deltaUnit());
		await s.until(() => s.lines.length >= 3);
		s.eof();
		expect(await run).toBe(0);
		expect(s.lines).toEqual([
			{
				t: "hello",
				v: 1,
				platform: "ios",
				name: "warden-iphone-1",
				width: expect.any(Number),
				height: expect.any(Number),
				watch: false,
			},
			{ t: "au", seq: 1, key: true, ptsUs: 10, codec: "avc1.640028", data: expect.any(String) },
			{ t: "au", seq: 2, key: false, ptsUs: 20, data: expect.any(String) },
			{ t: "end", reason: "closed" },
		]);
		expect(s.device.count("stop")).toBe(1);
	});

	test("a tap piped in is applied before the end of stdin closes the stream", async () => {
		const s = setup();
		s.say(...TAP);
		s.eof();
		expect(await s.run()).toBe(0);
		expect(s.device.touches).toEqual(["down 5,6", "up"]);
	});

	test("the end of stdin lifts a finger still down", async () => {
		const s = setup();
		s.say(TAP[0]);
		s.eof();
		expect(await s.run()).toBe(0);
		expect(s.device.touches).toEqual(["down 5,6", "cancel"]);
	});

	test("keyframe asks the encoder; close ends; a line that is neither is an input-error and the stream goes on", async () => {
		const s = setup();
		const run = s.run();
		await s.started();
		const before = s.device.count("keyframe");
		s.say("nonsense\n", { t: "keyframe" }, { t: "input", frame: { type: "nope" } });
		await s.until(() => s.device.count("keyframe") > before && s.lines.length >= 3);
		s.say({ t: "close" });
		expect(await run).toBe(0);
		const errors = s.lines.filter((l) => l.t === "input-error").map((l) => l.type);
		expect(errors).toEqual(["invalid", "nope"]);
	});

	test("--watch refuses input", async () => {
		const s = setup({ argv: ["--watch"] });
		s.say(...TAP);
		s.eof();
		await s.run();
		expect(s.lines[0]).toMatchObject({ t: "hello", watch: true });
		expect(s.lines).toContainEqual({ t: "input-error", type: "touch", message: "watch only" });
		expect(s.device.touches).toEqual([]);
	});

	test("a released lease ends it by itself: exit 11", async () => {
		const s = setup();
		const run = s.run();
		await s.started();
		s.release();
		expect(await run).toBe(11);
		expect(s.lines.at(-1)).toEqual({ t: "end", reason: "lease-released" });
		expect(s.device.count("stop")).toBe(1);
	});

	test("a newer stream on the same lease supersedes it: exit 0, and the newer one is not stopped", async () => {
		const s = setup();
		const run = s.run();
		await s.started();
		const newer: Array<Record<string, unknown>> = [];
		let end!: () => void;
		const stdin = new ReadableStream<Uint8Array>({
			start: (c) => {
				end = () => c.close();
			},
		});
		const second = createStreamCommand({
			...s.deps,
			input: () => stdin,
			out: { ...s.out, write: (line) => void newer.push(JSON.parse(line)) },
		}).run(s.ctx);
		expect(await run).toBe(0);
		expect(s.lines.at(-1)).toEqual({ t: "end", reason: "superseded" });
		expect(s.device.count("stop")).toBe(0);
		end();
		expect(await second).toBe(0);
		expect(newer.at(-1)).toEqual({ t: "end", reason: "closed" });
	});

	test("a stream the device ends is source-failed with why: exit 1", async () => {
		const s = setup();
		s.deps.embed = { ...s.device.deps, eofGraceMs: 20 };
		const run = s.run();
		await s.started();
		s.device.endReader();
		expect(await run).toBe(1);
		expect(s.lines.at(-1)).toEqual({ t: "end", reason: "source-failed", message: expect.any(String) });
	});

	test("a reader that stopped reading gets no pile of units, and the lease's end still ends it", async () => {
		const s = setup();
		s.out.drained = () => new Promise(() => undefined);
		s.out.backlogged = () => true;
		const run = s.run();
		await s.started();
		s.device.send(keyUnit(), ...Array.from({ length: 50 }, deltaUnit));
		await Bun.sleep(50);
		expect(s.lines.filter((l) => l.t === "au")).toHaveLength(0);
		s.release();
		expect(await run).toBe(11);
	});

	test("output nobody reads any more ends it", async () => {
		const s = setup();
		const run = s.run();
		await s.started();
		s.breakOutput();
		expect(await run).toBe(0);
		expect(s.device.count("stop")).toBe(1);
	});
});

describe("warden stream: refusals are one error line, exit 2, nothing started", () => {
	test("another session's lease is NOT_OWNER", async () => {
		const s = setup({ owner: OTHER });
		expect(await s.run()).toBe(2);
		expect(s.lines).toEqual([{ t: "error", code: "NOT_OWNER", message: expect.stringContaining("not yours") }]);
		expect(s.device.ops).toEqual([]);
	});

	test("numbers out of range are USAGE", async () => {
		const bad = [
			["--fps", "0"],
			["--fps", "61"],
			["--fps", "x"],
			["--max-edge", "159"],
			["--max-edge", "9000"],
			["--max-bitrate", "1"],
			["--max-bitrate", "20000001"],
		];
		for (const argv of bad) {
			const s = setup({ argv });
			expect(await s.run()).toBe(2);
			expect(s.lines).toEqual([{ t: "error", code: "USAGE", message: expect.stringContaining(String(argv[0])) }]);
			expect(s.device.ops).toEqual([]);
		}
	});

	test("numbers in range reach the encoder, --max-edge 0 too", async () => {
		const s = setup({ argv: ["--fps", "30", "--max-edge", "0", "--max-bitrate", "500000"] });
		s.eof();
		expect(await s.run()).toBe(0);
		expect(s.device.starts).toEqual([{ fps: 30, maxEdge: 0, bitrate: 500_000 }]);
	});

	test("a device that cannot be opened is SOURCE, exit 1", async () => {
		const s = setup();
		s.deps.embed = { ...s.device.deps, openDriver: async () => ({ success: false, error: "no helper" }) };
		expect(await s.run()).toBe(1);
		expect(s.lines).toMatchObject([{ t: "error", code: "SOURCE" }]);
	});
});
