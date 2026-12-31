import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExecResult } from "@delacour/warden-core/exec";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { isWsl } from "../npm/viewer";
import {
	EXIT_TIMEOUT_S,
	type ServiceEnv,
	type ServicePaths,
	type ServiceState,
	serviceEnvironment,
	servicePaths,
	untilRunning,
} from "./service";
import { HOST_SERVICE_ENV, SERVICE_LABEL } from "./service-label";

/**
 * The uplink as a systemd user service (`~/.config/systemd/user/nz.co.warden.host-uplink.service`): what `service.ts`
 * is on a Mac, for Linux and WSL2. The same rules hold: started again after a non-zero exit (a crash, an update) and
 * not after exit 0, the same environment, the same log files. A user service runs while its user is logged in, so
 * lingering is what brings it up at boot.
 */

const UNIT = `${SERVICE_LABEL}.service`;

export type SystemdPaths = Omit<ServicePaths, "plist"> & { unit: string };

export function systemdPaths(env: Record<string, string | undefined>): SystemdPaths {
	const { plist: _, ...shared } = servicePaths(env);
	return { ...shared, unit: join(env.HOME ?? "", ".config", "systemd", "user", UNIT) };
}

/** A double-quoted unit value: `%` starts a specifier, and a line break would start a directive of its own. */
function quoted(value: string): string {
	const text = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("\n", "\\n");
	return `"${text}"`;
}

const ENVIRONMENT_LINE = /^Environment="((?:[^"\\]|\\.)*)"$/gm;

/** What {@link quoted} wrote, read back. */
const unquoted = (text: string): string =>
	text.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c)).replaceAll("%%", "%");

/** The environment the installed unit runs with, which claims get too; undefined with no unit. */
export function unitEnvironment(env: Record<string, string | undefined>): Record<string, string> | undefined {
	const { unit } = systemdPaths(env);
	if (!existsSync(unit)) return undefined;
	const pairs = [...readFileSync(unit, "utf8").matchAll(ENVIRONMENT_LINE)].map(([, text = ""]) => unquoted(text));
	return Object.fromEntries(pairs.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
}

/** An `ExecStart=` word: `$` would expand there, and only there. */
const execWord = (value: string): string => quoted(value).replaceAll("$", () => "$$");

/**
 * `KillMode=process`: the emulators and the adb server a claim starts live in this unit's cgroup, and the default would
 * kill them at every restart. `OOMPolicy=continue`: likewise an emulator the kernel kills for memory would stop the uplink.
 */
export function systemdUnit(o: {
	self: readonly string[];
	paths: SystemdPaths;
	env: Record<string, string | undefined>;
}): string {
	const argv = [...o.self, "host", "uplink", "--token-file", o.paths.tokenFile];
	const environment: Array<[string, string]> = [...serviceEnvironment(o.env), [HOST_SERVICE_ENV, SERVICE_LABEL]];
	const logTo = (path: string) => `append:${path.replaceAll("%", "%%")}`;
	return [
		"[Unit]",
		"Description=Warden runner uplink",
		"StartLimitIntervalSec=0",
		"",
		"[Service]",
		`ExecStart=${argv.map(execWord).join(" ")}`,
		...environment.map(([key, value]) => `Environment=${quoted(`${key}=${value}`)}`),
		"Restart=on-failure",
		"RestartSec=10",
		`TimeoutStopSec=${EXIT_TIMEOUT_S}`,
		"KillMode=process",
		"OOMPolicy=continue",
		`StandardOutput=${logTo(o.paths.stdout)}`,
		`StandardError=${logTo(o.paths.stderr)}`,
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	].join("\n");
}

/** A shell from `su` or `sudo -u` has no `XDG_RUNTIME_DIR`, without which systemctl cannot find the user's manager. */
function run(s: ServiceEnv, cmd: readonly string[]): Promise<ExecResult> {
	return s.exec(cmd, { env: { XDG_RUNTIME_DIR: s.env.XDG_RUNTIME_DIR || `/run/user/${s.uid}` } });
}

const systemctl = (s: ServiceEnv, ...args: string[]) => run(s, ["systemctl", "--user", ...args]);

const lastLines = (r: ExecResult) => (r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ");

function systemctlError(verb: string, r: ExecResult): string {
	const why = lastLines(r);
	return `systemctl --user ${verb} failed (exit ${r.exitCode})${why ? `: ${why}` : ""}`;
}

/** Why the service cannot run here, or undefined. Asked before enrollment spends its one-time code. */
export async function systemdProblem(s: ServiceEnv): Promise<string | undefined> {
	const r = await systemctl(s, "show-environment");
	if (r.exitCode === 0) return undefined;
	const why = r.exitCode === 127 ? "systemctl was not found" : lastLines(r) || `systemctl exited ${r.exitCode}`;
	const fix = isWsl("linux", s.env)
		? "put systemd=true under [boot] in /etc/wsl.conf, run wsl --shutdown in Windows and open the distro again"
		: `log in as this user directly (not through su or sudo) or run ${lingerCommand(s.env)}`;
	return `the background service needs a systemd user session (${why}): ${fix}, or pass --no-service and run warden host uplink yourself`;
}

/** Write the unit (atomically) and make the logs dir. Does not load it. */
export function installUnit(s: ServiceEnv, self: readonly string[]): SystemdPaths {
	const paths = systemdPaths(s.env);
	mkdirSync(dirname(paths.unit), { recursive: true });
	mkdirSync(paths.logDir, { recursive: true, mode: 0o700 });
	const tmp = `${paths.unit}.${process.pid}.tmp`;
	writeFileSync(tmp, systemdUnit({ self, paths, env: s.env }), { mode: 0o644 });
	chmodSync(tmp, 0o644);
	renameSync(tmp, paths.unit);
	return paths;
}

/** `systemctl show --property=LoadState,ActiveState,MainPID,ExecMainStatus` → state. */
export function parseSystemctlShow(stdout: string): ServiceState {
	const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(stdout)?.[1]?.trim();
	if (field("LoadState") === "not-found") return { kind: "not-installed" };
	const pid = Number(field("MainPID"));
	if (field("ActiveState") === "active" && Number.isInteger(pid) && pid > 0) return { kind: "running", pid };
	const lastExit = Number(field("ExecMainStatus") || Number.NaN);
	return Number.isInteger(lastExit) ? { kind: "stopped", lastExit } : { kind: "stopped" };
}

export async function unitStatus(s: ServiceEnv): Promise<ServiceState> {
	if (!existsSync(systemdPaths(s.env).unit)) return { kind: "not-installed" };
	const shown = await systemctl(s, "show", UNIT, "--property=LoadState,ActiveState,MainPID,ExecMainStatus");
	return shown.exitCode === 0 ? parseSystemctlShow(shown.stdout) : { kind: "not-loaded" };
}

/** Load the unit as it is now, have it start at every boot, and (re)start it. */
export async function startUnit(s: ServiceEnv): Promise<Result<ServiceState>> {
	if (!existsSync(systemdPaths(s.env).unit)) {
		return err(`no ${SERVICE_LABEL} service installed: run warden host enroll first`);
	}
	for (const [verb, ...rest] of [["daemon-reload"], ["enable", UNIT], ["restart", UNIT]] as const) {
		const r = await systemctl(s, verb, ...rest);
		if (r.exitCode !== 0) return err(systemctlError(verb, r));
	}
	return ok(await untilRunning(s, () => unitStatus(s)));
}

/** Stop it. It comes back at the next boot while the unit stays installed. */
export async function stopUnit(s: ServiceEnv): Promise<Result<ServiceState>> {
	const state = await unitStatus(s);
	if (state.kind === "not-installed") return ok(state);
	const r = await systemctl(s, "stop", UNIT);
	return r.exitCode === 0 ? ok(await unitStatus(s)) : err(systemctlError("stop", r));
}

export async function uninstallUnit(s: ServiceEnv): Promise<Result<ServiceState>> {
	const { unit } = systemdPaths(s.env);
	if (existsSync(unit)) {
		const r = await systemctl(s, "disable", "--now", UNIT);
		if (r.exitCode !== 0) return err(systemctlError("disable", r));
		rmSync(unit, { force: true });
		await systemctl(s, "daemon-reload");
	}
	return ok({ kind: "not-installed" });
}

/** Whether the user's services start at boot and outlive a logout. */
export async function lingers(s: ServiceEnv): Promise<boolean> {
	const r = await run(s, ["loginctl", "show-user", String(s.uid), "--property=Linger", "--value"]);
	return r.exitCode === 0 && r.stdout.trim() === "yes";
}

/** Turn lingering on for this user. False = the machine wants an administrator for it ({@link lingerCommand}). */
export async function enableLinger(s: ServiceEnv): Promise<boolean> {
	if (await lingers(s)) return true;
	return (await run(s, ["loginctl", "--no-ask-password", "enable-linger"])).exitCode === 0;
}

export function lingerCommand(env: Record<string, string | undefined>): string {
	return `sudo loginctl enable-linger ${env.USER || "<user>"}`;
}
