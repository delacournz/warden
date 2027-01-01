import { describe, expect, test } from "bun:test";
import { type PublisherProcess, relayStream } from "./relay";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** A pushable byte stream. */
function pipe() {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const stream = new ReadableStream<Uint8Array>({
		start: (c) => {
			controller = c;
		},
	});
	return {
		stream,
		push: (text: string) => controller.enqueue(enc.encode(text)),
		end: () => controller.close(),
	};
}

/** A publisher whose stdout the test writes and whose stdin it reads; it exits 0 when its stdin ends. */
function fakePublisher(opts: { exitOnStdinEnd?: number } = {}) {
	const out = pipe();
	const stdinLines: string[] = [];
	let resolveExit!: (code: number) => void;
	const exited = new Promise<number>((r) => {
		resolveExit = r;
	});
	let killed = false;
	const exit = (code: number) => {
		out.end();
		resolveExit(code);
	};
	const proc: PublisherProcess = {
		stdin: {
			write: (chunk: string | Uint8Array) => {
				stdinLines.push(typeof chunk === "string" ? chunk : dec.decode(chunk));
			},
			end: () => {
				if (opts.exitOnStdinEnd !== undefined) exit(opts.exitOnStdinEnd);
			},
		},
		stdout: out.stream,
		exited,
		kill: () => {
			killed = true;
			exit(143);
		},
	};
	return { proc, out, stdinLines, exit, killed: () => killed };
}

function fakeStream() {
	const calls: string[] = [];
	return {
		calls,
		keyframe: async () => {
			calls.push("keyframe");
			return { success: true as const, data: {} };
		},
		stop: async () => {
			calls.push("stop");
		},
	};
}

function harness(publisherOpts: { exitOnStdinEnd?: number } = { exitOnStdinEnd: 0 }, encoder?: "device" | "own") {
	const publisher = fakePublisher(publisherOpts);
	const stdin = pipe();
	const written: string[] = [];
	const inputs: string[] = [];
	const stream = fakeStream();
	const events: string[] = [];
	const run = relayStream({
		input: stdin.stream,
		write: (bytes) => written.push(dec.decode(bytes)),
		publisher: publisher.proc,
		stream,
		...(encoder === undefined ? {} : { encoder }),
		onInput: async (data) => {
			inputs.push(data);
			await Bun.sleep(1);
		},
		onEnd: async () => {
			events.push("end");
		},
		log: () => undefined,
		killAfterMs: 50,
	});
	return { publisher, stdin, written, inputs, stream, events, run };
}

describe("relayStream", () => {
	test("publisher lines go out verbatim, ours go in verbatim; EOF ends it and stops the stream", async () => {
		const h = harness();
		const offer = '{"t":"offer","sdp":"v=0\\r\\n"}\n';
		const stats = '{"t":"stats","fps":59.9,"bitrate":1}\n';
		h.publisher.out.push(offer);
		h.publisher.out.push(stats.slice(0, 10));
		h.publisher.out.push(stats.slice(10));
		const answer = '{"t":"answer","sdp":"x"}\n';
		h.stdin.push(answer);
		h.stdin.push('{"t":"candidate","candidate":"c"}\n');
		await Bun.sleep(5);
		h.stdin.end();
		expect(await h.run).toBe(0);
		expect(h.written).toEqual([offer, stats]);
		expect(h.publisher.stdinLines).toEqual([answer, '{"t":"candidate","candidate":"c"}\n']);
		expect(h.stream.calls).toEqual(["stop"]);
		expect(h.events).toEqual(["end"]);
	});

	test("keyframe-request asks the device for an IDR and is still passed through", async () => {
		const h = harness();
		const line = '{"t":"keyframe-request","reason":"connected"}\n';
		h.publisher.out.push(line);
		await Bun.sleep(5);
		h.stdin.end();
		await h.run;
		expect(h.written).toEqual([line]);
		expect(h.stream.calls).toEqual(["keyframe", "stop"]);
	});

	test("input lines are taken off the stream and applied in order, never passed through", async () => {
		const h = harness();
		for (const n of [1, 2, 3]) {
			h.publisher.out.push(`${JSON.stringify({ t: "input", channel: "input-moves", data: `{"n":${n}}` })}\n`);
		}
		h.publisher.out.push('{"t":"input","channel":"input","data":5}\n');
		await Bun.sleep(20);
		h.stdin.end();
		await h.run;
		expect(h.written).toEqual([]);
		expect(h.inputs).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
	});

	test("close is forwarded and ends the relay", async () => {
		const h = harness({});
		h.stdin.push('{"t":"close"}\n');
		await Bun.sleep(5);
		h.publisher.exit(0);
		expect(await h.run).toBe(0);
		expect(h.publisher.stdinLines).toEqual(['{"t":"close"}\n']);
		expect(h.stream.calls).toEqual(["stop"]);
	});

	test("a publisher that ignores close is killed; one that fails is exit 1, still stopping the stream", async () => {
		const stuck = harness({});
		stuck.stdin.end();
		expect(await stuck.run).toBe(1);
		expect(stuck.publisher.killed()).toBe(true);
		expect(stuck.stream.calls).toEqual(["stop"]);

		const failed = harness({});
		failed.publisher.out.push('{"t":"error","code":"SOURCE","message":"socket"}\n');
		failed.publisher.exit(1);
		expect(await failed.run).toBe(1);
		expect(failed.written).toEqual(['{"t":"error","code":"SOURCE","message":"socket"}\n']);
		expect(failed.stream.calls).toEqual(["stop"]);
		expect(failed.events).toEqual(["end"]);
	});

	test("a device's shared encoder is not stopped once the device closed the stream: a newer viewer has it", async () => {
		const sourceGone = async (encoder: "device" | "own") => {
			const h = harness({}, encoder);
			h.publisher.out.push('{"t":"error","code":"SOURCE","message":"the stream socket closed"}\n');
			h.publisher.exit(1);
			expect(await h.run).toBe(1);
			expect(h.events).toEqual(["end"]);
			return h.stream.calls;
		};
		expect(await sourceGone("device")).toEqual([]);
		expect(await sourceGone("own")).toEqual(["stop"]);
	});

	test("a shared encoder still stops when the viewer goes or its connection fails", async () => {
		const left = harness({ exitOnStdinEnd: 0 }, "device");
		left.stdin.end();
		await left.run;
		expect(left.stream.calls).toEqual(["stop"]);

		const failed = harness({}, "device");
		failed.publisher.out.push('{"t":"error","code":"RTC","message":"ice"}\n');
		failed.publisher.exit(1);
		await failed.run;
		expect(failed.stream.calls).toEqual(["stop"]);
	});
});
