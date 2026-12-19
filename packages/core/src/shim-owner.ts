/**
 * The npm package's `warden` is a node shim that runs the platform binary as its child, so the binary's parent is
 * the shim (a new pid on every call), not the shell that ran it. The shim hands the binary its own pid and its
 * parent's; the binary trusts that parent only while its own parent is that shim, so a warden started by warden
 * (which inherits the env) keeps its own parent. No imports: the shim bundle runs on node.
 */

/** The shim's pid, as the binary's expected parent. */
export const SHIM_PID_ENV = "WARDEN_SHIM_PID";
/** The shim's parent: the shell (or script) that ran `warden`. */
export const SHIM_PPID_ENV = "WARDEN_SHIM_PPID";

type Env = Record<string, string | undefined>;

/** The env the shim starts the binary with. */
export function shimChildEnv(env: Env, shimPid: number, shimPpid: number): Env {
	return { ...env, [SHIM_PID_ENV]: String(shimPid), [SHIM_PPID_ENV]: String(shimPpid) };
}

function positivePid(raw: string | undefined): number | undefined {
	if (!raw || !/^\d+$/.test(raw)) return undefined;
	const pid = Number(raw);
	return pid > 0 ? pid : undefined;
}

/**
 * The process the shell started to run `warden`: the shim when the shim ran us, else this process. A shell that runs
 * its last command in place (`bash -c "warden claim … && warden view"`) becomes that process, keeping its pid.
 */
export function launchedPid(env: Env, pid: number, ppid: number): number {
	return positivePid(env[SHIM_PID_ENV]) === ppid ? ppid : pid;
}

/** The process that invoked this warden: the shim's parent when the shim ran us, else our own parent. */
export function invokingPid(env: Env, ppid: number): number {
	const shim = positivePid(env[SHIM_PID_ENV]);
	const shell = positivePid(env[SHIM_PPID_ENV]);
	return shim === ppid && shell !== undefined ? shell : ppid;
}
