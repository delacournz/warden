import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Exec } from "@delacour/warden-core/exec";
import { wardenHome } from "@delacour/warden-core/store";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { type ServiceEnv, type ServicePaths, serviceEnvironment, servicePaths } from "./service";

/**
 * Keeping the uplink running on Linux: a systemd user unit, else the detached supervisor (`host bootstrap
 * --supervise`, also macOS's way without a GUI session). The unit restarts after a crash only (`Restart=on-failure`),
 * so a final relay close (exit 0) stays stopped, and `KillMode=process` keeps the emulators the uplink's commands
 * started when the uplink itself restarts. `systemctl` / `loginctl` run through the injected exec and every path
 * comes from the injected env.
 */

export const SYSTEMD_UNIT = "warden-host-uplink.service";

type Env = Record<string, string | undefined>;

export function systemdUnitPath(env: Env): string {
	const config = env.XDG_CONFIG_HOME || join(env.HOME ?? "", ".config");
	return join(config, "systemd", "user", SYSTEMD_UNIT);
}

/** `%` starts a specifier anywhere in a unit file. */
const specifiers = (value: string) => value.replaceAll("%", "%%");

/** A double quoted unit file word, with C escapes. */
const quoted = (value: string) =>
	`"${specifiers(value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n"))}"`;

/** `ExecStart` also substitutes `$VAR`. */
const execWord = (value: string) => quoted(value.replaceAll("$", "$$$$"));

/** The unit: `<self> host uplink --token-file <path>` with the LaunchAgent's env allow-list, never a secret. */
export function systemdUnit(o: { self: readonly string[]; paths: ServicePaths; env: Env }): string {
	const argv = [...o.self, "host", "uplink", "--token-file", o.paths.tokenFile];
	return [
		"[Unit]",
		"Description=warden host uplink",
		"StartLimitIntervalSec=0",
		"",
		"[Service]",
		`ExecStart=${argv.map(execWord).join(" ")}`,
		...serviceEnvironment(o.env).map(([k, v]) => `Environment=${quoted(`${k}=${v}`)}`),
		"Restart=on-failure",
		"RestartSec=10",
		"KillMode=process",
		`StandardOutput=append:${specifiers(o.paths.stdout)}`,
		`StandardError=append:${specifiers(o.paths.stderr)}`,
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	].join("\n");
}

/** Write the unit (atomically) and make the logs dir. Does not load it. */
export function installSystemdUnit(s: ServiceEnv, self: readonly string[]): void {
	const unit = systemdUnitPath(s.env);
	const paths = servicePaths(s.env);
	mkdirSync(dirname(unit), { recursive: true });
	mkdirSync(paths.logDir, { recursive: true, mode: 0o700 });
	const tmp = `${unit}.${process.pid}.tmp`;
	writeFileSync(tmp, systemdUnit({ self, paths, env: s.env }), { mode: 0o644 });
	chmodSync(tmp, 0o644);
	renameSync(tmp, unit);
}

async function lingering(s: ServiceEnv): Promise<boolean> {
	const shown = await s.exec(["loginctl", "show-user", String(s.uid), "--property=Linger"]);
	return shown.exitCode === 0 && shown.stdout.trim() === "Linger=yes";
}

/**
 * A user manager that answers and outlives this login. Without lingering systemd stops the user's units when the last
 * session ends, and a provisioned machine is set up over one ssh session, so lingering is turned on here (never
 * prompting); refused = not usable.
 */
export async function systemdUsable(s: ServiceEnv): Promise<boolean> {
	if ((await s.exec(["systemctl", "--user", "show-environment"])).exitCode !== 0) return false;
	if (await lingering(s)) return true;
	await s.exec(["loginctl", "--no-ask-password", "enable-linger", String(s.uid)]);
	return lingering(s);
}

/** Running, or waiting out `RestartSec` after a crash. */
export async function systemdRunning(s: ServiceEnv): Promise<boolean> {
	const state = await s.exec(["systemctl", "--user", "is-active", SYSTEMD_UNIT]);
	return ["active", "activating", "reloading"].includes(state.stdout.trim());
}

async function systemctl(s: ServiceEnv, verb: string, ...args: string[]): Promise<Result<void>> {
	const r = await s.exec(["systemctl", "--user", verb, ...args]);
	if (r.exitCode === 0) return ok(undefined);
	const why = (r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ");
	return err(`systemctl --user ${verb} failed (exit ${r.exitCode})${why ? `: ${why}` : ""}`);
}

/** Load, enable (it comes back after a reboot) and (re)start the installed unit. */
export async function startSystemdUnit(s: ServiceEnv): Promise<Result<void>> {
	const reloaded = await systemctl(s, "daemon-reload");
	if (!reloaded.success) return reloaded;
	const enabled = await systemctl(s, "enable", SYSTEMD_UNIT);
	if (!enabled.success) return enabled;
	return systemctl(s, "restart", SYSTEMD_UNIT);
}

/** Stop and delete the unit; nothing to do without one. */
export async function uninstallSystemdUnit(s: ServiceEnv): Promise<Result<void>> {
	const unit = systemdUnitPath(s.env);
	if (!existsSync(unit)) return ok(undefined);
	const disabled = await systemctl(s, "disable", "--now", SYSTEMD_UNIT);
	if (!disabled.success && (await systemdRunning(s))) return disabled;
	rmSync(unit, { force: true });
	await systemctl(s, "daemon-reload");
	return ok(undefined);
}

export function supervisorPidPath(env: Env): string {
	return join(wardenHome(env), "hosts", "uplink-supervisor.pid");
}

/** What finding the detached supervisor reaches: its pid file and the process table. */
export type ProcessEnv = { env: Env; exec: Exec; os: NodeJS.Platform };

function readPid(env: Env): number | undefined {
	try {
		const pid = Number(readFileSync(supervisorPidPath(env), "utf8").trim());
		return Number.isInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The detached supervisor's pid, when the pid file names a process that is one. Linux reads `/proc` (a slim image has
 * no `ps`).
 */
export async function detachedRunning(p: ProcessEnv): Promise<number | undefined> {
	const pid = readPid(p.env);
	if (pid === undefined) return undefined;
	const found = await p.exec(
		p.os === "linux" ? ["cat", `/proc/${pid}/cmdline`] : ["ps", "-p", String(pid), "-o", "command="]
	);
	const command = found.stdout.replaceAll("\0", " ");
	return found.exitCode === 0 && command.includes("host bootstrap --supervise") ? pid : undefined;
}

/** Ask a running detached supervisor to stop (it stops its uplink) and forget it. */
export async function stopDetached(p: ProcessEnv): Promise<void> {
	const pid = await detachedRunning(p);
	if (pid !== undefined) await p.exec(["kill", String(pid)]);
	rmSync(supervisorPidPath(p.env), { force: true });
}
