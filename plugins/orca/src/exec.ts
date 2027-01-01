import { execFile } from "node:child_process";
import { delimiter, dirname, isAbsolute } from "node:path";

export type ExecResult = { code: number; stdout: string; stderr: string };
export type ExecOptions = { env?: Record<string, string | undefined>; timeoutMs: number };
/** Runs a program without a shell. Never rejects: a program that cannot start is code 127, a timeout 124. */
export type Exec = (argv: readonly string[], options: ExecOptions) => Promise<ExecResult>;

const MAX_OUTPUT = 8 * 1024 * 1024;

export const nodeExec: Exec = ([program = "", ...args], { env, timeoutMs }) =>
	new Promise((resolve) => {
		execFile(program, args, { env, timeout: timeoutMs, maxBuffer: MAX_OUTPUT }, (error, stdout, stderr) => {
			if (!error) return resolve({ code: 0, stdout, stderr });
			if (error.killed) return resolve({ code: 124, stdout, stderr: `no answer within ${timeoutMs} ms` });
			const code = typeof error.code === "number" ? error.code : 127;
			resolve({ code, stdout, stderr: stderr || error.message });
		});
	});

/** The env with a program's own folder last on `PATH`: a CLI installed by npm needs the `node` beside it. */
export function withDirOf(
	env: Record<string, string | undefined>,
	program: string | undefined
): Record<string, string | undefined> {
	if (!program || !isAbsolute(program)) return env;
	return { ...env, PATH: [env.PATH, dirname(program)].filter(Boolean).join(delimiter) };
}
