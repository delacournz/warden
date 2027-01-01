import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { encodeLine, parseStreamOut, type StreamIn, type StreamOut } from "@delacour/warden-embed/protocol";

export type StreamHandlers = {
	message: (message: StreamOut) => void;
	/** Once, after the last message. `stderr`: its end, for telling why nothing came. */
	exit: (stderr: string) => void;
};
export type StreamProcess = {
	write(message: StreamIn): void;
	/** Lets the device go and resolves once the process is gone. */
	close(): Promise<void>;
};
export type OpenStream = (
	argv: readonly string[],
	env: Record<string, string | undefined>,
	on: StreamHandlers
) => StreamProcess;

/** `warden stream` puts a device's settings back when it closes; only one that hangs longer is told to end. */
const CLOSE_MS = 3_000;
const STDERR_CHARS = 2_000;

/**
 * `warden stream` as a child of this process, never detached. Its stdin is this process's pipe, so however this
 * process ends, warden reads the end of it, lifts a held finger and stops.
 */
export const openStream: OpenStream = ([program = "", ...args], env, on) => {
	const child = spawn(program, args, { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
	let stderr = "";
	let gone = false;
	let killer: ReturnType<typeof setTimeout> | undefined;
	const { promise, resolve } = Promise.withResolvers<void>();

	const finish = () => {
		if (gone) return;
		gone = true;
		clearTimeout(killer);
		on.exit(stderr.trim());
		resolve();
	};
	child.on("error", (error) => {
		stderr += error.message;
		// Never started, so no `close` may follow.
		if (child.pid === undefined) finish();
	});
	child.on("close", finish);
	// A pipe that breaks when the child ends is reported by its exit.
	for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.on("error", () => undefined);
	child.stderr.setEncoding("utf8").on("data", (text: string) => {
		stderr = (stderr + text).slice(-STDERR_CHARS);
	});
	createInterface({ input: child.stdout }).on("line", (line) => {
		const message = parseStreamOut(line);
		if (message.success) on.message(message.data);
	});

	const write = (message: StreamIn) => {
		if (!gone && child.stdin.writable) child.stdin.write(encodeLine(message));
	};
	return {
		write,
		close() {
			if (!gone && killer === undefined) {
				write({ t: "close" });
				child.stdin.end();
				killer = setTimeout(() => child.kill("SIGTERM"), CLOSE_MS);
			}
			return promise;
		},
	};
};
