import { exitCodeOf } from "./lease-session";
import type { MetroProc } from "./metro";
import { createLineMasker } from "./metro-mask";

/** After Metro exits, how long its pipes get to drain: a grandchild can hold them open for good. */
const DRAIN_MS = 500;

/** Reads `stream` into `sinks` until it ends or `stop` is called. */
function pump(stream: ReadableStream<Uint8Array>, sinks: readonly ((chunk: Uint8Array) => void)[]) {
	const reader = stream.getReader();
	const done = (async () => {
		for (;;) {
			const read = await reader.read();
			if (read.done) return;
			for (const sink of sinks) sink(read.value);
		}
	})().catch(() => undefined);
	return { done, stop: () => void reader.cancel().catch(() => undefined) };
}

/** As much of `process.stdout` / `process.stderr` as {@link safeWriter} uses. */
type Output = { write(chunk: Uint8Array): unknown; on(event: "error", listener: (error: Error) => void): unknown };

/** One writer per stream: each adds a listener, and Metro can be restarted any number of times. */
const writers = new WeakMap<Output, (chunk: Uint8Array) => void>();

/**
 * Writes to `out` until its reader is gone (`warden dev --json | head -1`), then drops the rest: a closed pipe must
 * end neither the session nor the reading of Metro's own pipes, which would fill up and stop it.
 */
export function safeWriter(out: Output): (chunk: Uint8Array) => void {
	const known = writers.get(out);
	if (known !== undefined) return known;
	let gone = false;
	const stop = () => {
		gone = true;
	};
	out.on("error", stop);
	const write = (chunk: Uint8Array) => {
		if (gone) return;
		try {
			out.write(chunk);
		} catch {
			stop();
		}
	};
	writers.set(out, write);
	return write;
}

/**
 * Metro on pipes: what it prints goes on to `show` (stderr to `showError`), through `mask` line by line when there is
 * one, and as it came to `record` (the session's `metro.log`). Its stdin stays the caller's. Not for an interactive
 * terminal: piped, Expo takes no key commands.
 */
export function spawnTee(
	cmd: string[],
	env: Record<string, string | undefined>,
	cwd: string,
	record: (chunk: Uint8Array) => void,
	show: (chunk: Uint8Array) => void,
	showError: (chunk: Uint8Array) => void = show,
	mask?: (text: string) => string
): MetroProc {
	const proc = Bun.spawn(cmd, { cwd, env, stdin: "inherit", stdout: "pipe", stderr: "pipe" });
	const maskers = mask === undefined ? [] : [createLineMasker(mask, show), createLineMasker(mask, showError)];
	const pumps = [
		pump(proc.stdout, [maskers[0]?.write ?? show, record]),
		pump(proc.stderr, [maskers[1]?.write ?? showError, record]),
	];
	const exited = proc.exited.then(async (code) => {
		await Promise.race([Promise.all(pumps.map((p) => p.done)), Bun.sleep(DRAIN_MS)]);
		for (const p of pumps) p.stop();
		for (const masker of maskers) masker.end();
		return exitCodeOf(proc, code);
	});
	return { exited, kill: (signal) => proc.kill(signal) };
}
