import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Exec } from "@delacour/warden-core/exec";
import { wardenHome } from "@delacour/warden-core/store";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { TOOL_ENV } from "../viewer/desktop-record";
import { uplinkTokenPath } from "./enroll-store";
import { DIRECT_PORT_ENV } from "./tailscale";

/**
 * The uplink as a per-user LaunchAgent (`~/Library/LaunchAgents/nz.co.warden.host-uplink.plist`), not a
 * LaunchDaemon: Simulator needs the logged-in GUI session, so the agent runs in `gui/<uid>`. `KeepAlive` with
 * `SuccessfulExit: false` restarts it after a crash (non-zero exit) but not after the uplink exits 0 on a final
 * relay close (credential refused or revoked, another uplink took over), so it never loops against a refusal;
 * `stop` boots it out instead of killing it. `launchctl` runs through the injected
 * exec and every path comes from the injected env (`HOME`, `WARDEN_HOME`), so tests touch neither.
 */

export const SERVICE_LABEL = "nz.co.warden.host-uplink";

/** Holds {@link SERVICE_LABEL} in a systemd unit's environment, as launchd's own `XPC_SERVICE_NAME` does on a Mac. */
export const HOST_SERVICE_ENV = "WARDEN_HOST_SERVICE";

/** Whether this process was started by the background service, which starts it again after a non-zero exit. */
export function runsAsService(env: Record<string, string | undefined>): boolean {
	return env.XPC_SERVICE_NAME === SERVICE_LABEL || env[HOST_SERVICE_ENV] === SERVICE_LABEL;
}

/** What the service code reaches the outside world through. */
export type ServiceEnv = {
	env: Record<string, string | undefined>;
	exec: Exec;
	/** the GUI session's user id (`process.getuid()`) */
	uid: number;
	/** wait between looks at a starting service (default `Bun.sleep`) */
	sleep?: (ms: number) => Promise<void>;
	/** how many times to try loading the agent over one that is still ending (default: until launchd must have ended it) */
	replacePolls?: number;
};

export type ServicePaths = {
	plist: string;
	tokenFile: string;
	logDir: string;
	stdout: string;
	stderr: string;
};

/** The state of the agent in `gui/<uid>`: a discriminated union on `kind`. */
export type ServiceState =
	| { kind: "not-installed" }
	| { kind: "not-loaded" }
	| { kind: "running"; pid: number }
	| { kind: "stopped"; lastExit?: number };

export function servicePaths(env: Record<string, string | undefined>): ServicePaths {
	const home = env.HOME ?? "";
	const logDir = join(wardenHome(env), "logs");
	return {
		plist: join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`),
		tokenFile: uplinkTokenPath(env),
		logDir,
		stdout: join(logDir, "host-uplink.log"),
		stderr: join(logDir, "host-uplink.err.log"),
	};
}

/**
 * The environment the agent gets. launchd starts agents with a bare `PATH`, so the enrolling shell's `PATH` (xcrun,
 * adb, the Android SDK) and the few settings that locate tools or warden's own home are copied, and `WARDEN_EPHEMERAL`:
 * members' commands run with the agent's environment, so only there can a runner keep its simulators. Never a token.
 */
const SERVICE_ENV_KEYS = [
	...TOOL_ENV,
	"WARDEN_HOME",
	DIRECT_PORT_ENV,
	"WARDEN_NPM_REGISTRY",
	"WARDEN_EPHEMERAL",
] as const;

/** `https://user:password@host`: a login in a file anyone on the machine can read. */
const URL_WITH_LOGIN = /^[a-z]+:\/\/[^/]*@/i;

export function serviceEnvironment(env: Record<string, string | undefined>): Array<[string, string]> {
	const picked: Array<[string, string]> = [];
	for (const key of SERVICE_ENV_KEYS) {
		const value = key === "WARDEN_HOME" ? wardenHome(env) : env[key];
		if (value !== undefined && value !== "" && !URL_WITH_LOGIN.test(value)) picked.push([key, value]);
	}
	return picked;
}

function xml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const str = (value: string, indent: string) => `${indent}<string>${xml(value)}</string>`;

/**
 * Seconds from SIGTERM to SIGKILL. The uplink exits within seconds unless an update is being installed, which it finishes first;
 * launchd's default (about 5 s for an agent) would cut the package manager off halfway.
 */
export const EXIT_TIMEOUT_S = 120;

/** The agent's plist: `<self> host uplink --token-file <path>`, kept alive, logging under `$WARDEN_HOME/logs`. */
export function servicePlist(o: {
	self: readonly string[];
	paths: ServicePaths;
	env: Record<string, string | undefined>;
}): string {
	const argv = [...o.self, "host", "uplink", "--token-file", o.paths.tokenFile];
	const envLines = serviceEnvironment(o.env).flatMap(([k, v]) => [`\t\t<key>${xml(k)}</key>`, str(v, "\t\t")]);
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"\t<key>Label</key>",
		str(SERVICE_LABEL, "\t"),
		"\t<key>ProgramArguments</key>",
		"\t<array>",
		...argv.map((a) => str(a, "\t\t")),
		"\t</array>",
		"\t<key>EnvironmentVariables</key>",
		"\t<dict>",
		...envLines,
		"\t</dict>",
		"\t<key>RunAtLoad</key>",
		"\t<true/>",
		"\t<key>KeepAlive</key>",
		"\t<dict>",
		"\t\t<key>SuccessfulExit</key>",
		"\t\t<false/>",
		"\t</dict>",
		"\t<key>ProcessType</key>",
		str("Interactive", "\t"),
		"\t<key>ExitTimeOut</key>",
		`\t<integer>${EXIT_TIMEOUT_S}</integer>`,
		"\t<key>ThrottleInterval</key>",
		"\t<integer>10</integer>",
		"\t<key>StandardOutPath</key>",
		str(o.paths.stdout, "\t"),
		"\t<key>StandardErrorPath</key>",
		str(o.paths.stderr, "\t"),
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

/** Write the plist (atomically, 0644 as launchd expects) and make the logs dir. Does not load it. */
export function installService(s: ServiceEnv, self: readonly string[]): ServicePaths {
	const paths = servicePaths(s.env);
	mkdirSync(dirname(paths.plist), { recursive: true });
	mkdirSync(paths.logDir, { recursive: true, mode: 0o700 });
	const tmp = `${paths.plist}.${process.pid}.tmp`;
	writeFileSync(tmp, servicePlist({ self, paths, env: s.env }), { mode: 0o644 });
	chmodSync(tmp, 0o644);
	renameSync(tmp, paths.plist);
	return paths;
}

/** The environment in the installed plist, `{}` when it cannot be read. It may have been edited since it was written. */
export async function installedEnvironment(s: ServiceEnv): Promise<Record<string, string>> {
	const { plist } = servicePaths(s.env);
	const read = await s.exec(["plutil", "-extract", "EnvironmentVariables", "json", "-o", "-", plist]);
	if (read.exitCode !== 0) return {};
	try {
		const value: unknown = JSON.parse(read.stdout);
		if (typeof value !== "object" || value === null) return {};
		return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string"));
	} catch {
		return {};
	}
}

const target = (uid: number) => `gui/${uid}/${SERVICE_LABEL}`;

/** `launchctl print gui/<uid>/<label>` → state. */
export function parseLaunchctlPrint(stdout: string): ServiceState {
	const field = (name: string) => new RegExp(`^\\s*${name} = (.+)$`, "m").exec(stdout)?.[1]?.trim();
	const state = field("state");
	const pid = Number(field("pid"));
	if (state === "running" && Number.isInteger(pid) && pid > 0) return { kind: "running", pid };
	const lastExit = Number(field("last exit code"));
	return Number.isInteger(lastExit) ? { kind: "stopped", lastExit } : { kind: "stopped" };
}

export async function serviceStatus(s: ServiceEnv): Promise<ServiceState> {
	const installed = existsSync(servicePaths(s.env).plist);
	const printed = await s.exec(["launchctl", "print", target(s.uid)]);
	if (printed.exitCode !== 0) return installed ? { kind: "not-loaded" } : { kind: "not-installed" };
	return parseLaunchctlPrint(printed.stdout);
}

function launchctlError(verb: string, r: { exitCode: number; stdout: string; stderr: string }): string {
	const why = (r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ");
	return `launchctl ${verb} failed (exit ${r.exitCode})${why ? `: ${why}` : ""}`;
}

const START_POLL_MS = 200;
const START_POLLS = 15;

/** launchctl returns before the process is up, so a service just started reads as stopped (3 s at most to come up). */
export async function untilRunning(
	s: Pick<ServiceEnv, "sleep">,
	status: () => Promise<ServiceState>
): Promise<ServiceState> {
	const sleep = s.sleep ?? ((ms: number) => Bun.sleep(ms));
	let state = await status();
	for (let i = 0; i < START_POLLS && state.kind !== "running"; i++) {
		await sleep(START_POLL_MS);
		state = await status();
	}
	return state;
}

/** launchd ends the old process after {@link EXIT_TIMEOUT_S} at the latest; only then can its label be loaded again. */
const REPLACE_POLLS = ((EXIT_TIMEOUT_S + 5) * 1000) / START_POLL_MS;

/** Boot the loaded agent out and load the plist as it is now, once the old process is gone. */
async function replaceService(s: ServiceEnv, plist: string): Promise<Result<void>> {
	const sleep = s.sleep ?? ((ms: number) => Bun.sleep(ms));
	const stopped = await stopService(s);
	if (!stopped.success) return stopped;
	const bootstrap = () => s.exec(["launchctl", "bootstrap", `gui/${s.uid}`, plist]);
	let boot = await bootstrap();
	for (let i = 0; i < (s.replacePolls ?? REPLACE_POLLS) && boot.exitCode !== 0; i++) {
		await sleep(START_POLL_MS);
		boot = await bootstrap();
	}
	return boot.exitCode === 0 ? ok(undefined) : err(launchctlError("bootstrap", boot));
}

/**
 * Load the agent into the GUI session (it starts at once: `RunAtLoad`). Already loaded = replace it: `kickstart` restarts
 * the job launchd holds in memory and never reads a changed plist.
 */
export async function startService(s: ServiceEnv): Promise<Result<ServiceState>> {
	const { plist } = servicePaths(s.env);
	if (!existsSync(plist)) return err(`no ${SERVICE_LABEL} service installed: run warden host enroll first`);
	const boot = await s.exec(["launchctl", "bootstrap", `gui/${s.uid}`, plist]);
	if (boot.exitCode !== 0) {
		const loaded = await s.exec(["launchctl", "print", target(s.uid)]);
		if (loaded.exitCode !== 0) return err(launchctlError("bootstrap", boot));
		const replaced = await replaceService(s, plist);
		if (!replaced.success) return replaced;
	}
	return ok(await untilRunning(s, () => serviceStatus(s)));
}

/** `bootout`'s "Operation now in progress": launchd has taken the job out and is still ending its process. */
const BOOTOUT_IN_PROGRESS = 36;

/** Boot the agent out of the GUI session. It comes back at the next login while the plist stays installed. */
export async function stopService(s: ServiceEnv): Promise<Result<ServiceState>> {
	const out = await s.exec(["launchctl", "bootout", target(s.uid)]);
	const notLoaded = out.exitCode === 3 || out.exitCode === 113 || /No such process|Could not find/i.test(out.stderr);
	if (out.exitCode !== 0 && out.exitCode !== BOOTOUT_IN_PROGRESS && !notLoaded)
		return err(launchctlError("bootout", out));
	return ok(existsSync(servicePaths(s.env).plist) ? { kind: "not-loaded" } : { kind: "not-installed" });
}

/** Stop the agent and delete its plist. */
export async function uninstallService(s: ServiceEnv): Promise<Result<ServiceState>> {
	const stopped = await stopService(s);
	if (!stopped.success) return stopped;
	rmSync(servicePaths(s.env).plist, { force: true });
	return ok({ kind: "not-installed" });
}

export function describeService(state: ServiceState): string {
	switch (state.kind) {
		case "not-installed":
			return "not installed";
		case "not-loaded":
			return "installed, not loaded (warden host service start)";
		case "running":
			return `running (pid ${state.pid})`;
		case "stopped":
			return state.lastExit !== undefined ? `not running (last exit ${state.lastExit})` : "not running";
	}
}
