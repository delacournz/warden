import { exitCodeOf } from "./lease-session";
import type { MetroProc } from "./metro";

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

/**
 * Metro on pipes: what it prints goes on to `show` (stderr to `showError`) as it came and to `record` (the session's `metro.log`). Its stdin
 * stays the caller's. Not for an interactive terminal: piped, Expo takes no key commands.
 */
export function spawnTee(
	cmd: string[],
	env: Record<string, string | undefined>,
	cwd: string,
	record: (chunk: Uint8Array) => void,
	show: (chunk: Uint8Array) => void,
	showError: (chunk: Uint8Array) => void = show
): MetroProc {
	const proc = Bun.spawn(cmd, { cwd, env, stdin: "inherit", stdout: "pipe", stderr: "pipe" });
	const pumps = [pump(proc.stdout, [show, record]), pump(proc.stderr, [showError, record])];
	const exited = proc.exited.then(async (code) => {
		await Promise.race([Promise.all(pumps.map((p) => p.done)), Bun.sleep(DRAIN_MS)]);
		for (const p of pumps) p.stop();
		return exitCodeOf(proc, code);
	});
	return { exited, kill: (signal) => proc.kill(signal) };
}
