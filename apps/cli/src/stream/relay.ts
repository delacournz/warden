import type { DriverResult } from "@delacour/warden-e2e/driver/driver.types";

/** A running `warden-stream` (`Bun.spawn` with piped stdin/stdout fits). */
export type PublisherProcess = {
	stdin: { write(chunk: string | Uint8Array): unknown; end(): unknown };
	stdout: ReadableStream<Uint8Array>;
	exited: Promise<number>;
	kill(): void;
};

export type RelayDeps = {
	/** the caller's signalling (our stdin): answer, candidate, end-of-candidates, close */
	input: ReadableStream<Uint8Array>;
	/** our stdout; takes each line whole */
	write: (bytes: Uint8Array) => void;
	/** what the publisher gets of one of the caller's lines (default: the line as it came); undefined = nothing */
	filter?: (line: Uint8Array) => Uint8Array | undefined;
	publisher: PublisherProcess;
	stream: { keyframe(): DriverResult<unknown>; stop(): Promise<void> };
	/** who has the encoder behind `stream` (`OpenedStream.encoder`); anything but `device` is always stopped */
	encoder?: "device" | "own";
	/** one data channel text message (`input.data`), called in order, one at a time */
	onInput: (data: string) => Promise<void>;
	/** after the last input, before the stream stops (lift any held finger) */
	onEnd?: () => Promise<void>;
	log: (line: string) => void;
	/** a publisher still running this long after its stdin ended is killed (default 5000) */
	killAfterMs?: number;
	signal?: AbortSignal;
};

const NEWLINE = 0x0a;

/** Each line of `stream`, newline included, as the bytes that came (a last line without one too). */
export async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
	let pending = new Uint8Array(0);
	for await (const chunk of stream) {
		const joined = new Uint8Array(pending.length + chunk.length);
		joined.set(pending);
		joined.set(chunk, pending.length);
		let start = 0;
		for (let i = 0; i < joined.length; i++) {
			if (joined[i] === NEWLINE) {
				yield joined.subarray(start, i + 1);
				start = i + 1;
			}
		}
		pending = joined.slice(start);
	}
	if (pending.length > 0) yield pending;
}

const decoder = new TextDecoder();

/** The `t` of a protocol line and the line as an object, or undefined for anything that is not one. */
export function tagged(line: Uint8Array): { t: string; message: Record<string, unknown> } | undefined {
	try {
		const parsed: unknown = JSON.parse(decoder.decode(line));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const t = Reflect.get(parsed, "t");
		return typeof t === "string" ? { t, message: parsed as Record<string, unknown> } : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Relay `warden-stream`'s stdio protocol between the caller and the publisher: its stdout lines go out byte for byte,
 * except `input` (a data channel message: handed to `onInput`, in order, never passed on); a `keyframe-request` also
 * asks the device's encoder for an IDR (`stream.keyframe`). The caller's lines go to its stdin verbatim (or through `filter`); stdin EOF,
 * `close` or `signal` end the publisher's stdin, and one that has not exited `killAfterMs` later is killed. Always
 * ends with `onEnd` and `stream.stop()`, except on a `device` encoder whose stream the device closed (the publisher's
 * `SOURCE` error): a newer viewer started its own there, and a stop would end that one. Resolves 0 when the publisher exited 0, else 1.
 */
export async function relayStream(deps: RelayDeps): Promise<number> {
	const { publisher, stream, log } = deps;
	let inputs: Promise<void> = Promise.resolve();
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let stdinEnded = false;
	let sourceGone = false;
	const endPublisherStdin = () => {
		if (stdinEnded) return;
		stdinEnded = true;
		try {
			publisher.stdin.end();
		} catch {
			// already gone
		}
		killTimer = setTimeout(() => {
			log("warden-stream did not exit after close; killing it");
			publisher.kill();
		}, deps.killAfterMs ?? 5000);
	};
	deps.signal?.addEventListener("abort", endPublisherStdin, { once: true });

	const out = (async () => {
		for await (const line of lines(publisher.stdout)) {
			const message = tagged(line);
			if (message?.t === "input") {
				const data = message.message.data;
				if (typeof data !== "string") {
					log("dropped an input line without string data");
					continue;
				}
				inputs = inputs.then(() => deps.onInput(data).catch((error: unknown) => log(`input failed: ${String(error)}`)));
				continue;
			}
			if (message?.t === "error" && message.message.code === "SOURCE") sourceGone = true;
			if (message?.t === "keyframe-request") {
				void stream.keyframe().then(
					(result) => {
						if (!result.success) log(`stream.keyframe failed: ${result.error.message}`);
					},
					(error: unknown) => log(`stream.keyframe threw: ${String(error)}`)
				);
			}
			deps.write(line);
		}
	})();

	void (async () => {
		try {
			for await (const line of lines(deps.input)) {
				if (stdinEnded) break;
				const passed = deps.filter ? deps.filter(line) : line;
				if (passed !== undefined) publisher.stdin.write(passed);
				if (tagged(line)?.t === "close") break;
			}
		} catch (error) {
			log(`stdin failed: ${String(error)}`);
		}
		endPublisherStdin();
	})();

	let code: number;
	try {
		code = await publisher.exited;
		await out.catch((error: unknown) => log(`publisher stdout failed: ${String(error)}`));
	} finally {
		if (killTimer !== undefined) clearTimeout(killTimer);
		deps.signal?.removeEventListener("abort", endPublisherStdin);
		await inputs;
		await deps.onEnd?.().catch((error: unknown) => log(`ending input failed: ${String(error)}`));
		if (!(sourceGone && deps.encoder === "device")) await stream.stop();
	}
	return code === 0 ? 0 : 1;
}
