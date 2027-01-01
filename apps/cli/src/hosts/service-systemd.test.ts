import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Exec, ExecOptions } from "@delacour/warden-core/exec";
import { fakeExec, type TestContext, testContext } from "../testing";
import type { ServiceEnv } from "./service";
import { SERVICE_LABEL } from "./service-label";
import {
	enableLinger,
	installUnit,
	lingerCommand,
	parseSystemctlShow,
	startUnit,
	stopUnit,
	systemdPaths,
	systemdProblem,
	systemdUnit,
	uninstallUnit,
	unitEnvironment,
	unitStatus,
} from "./service-systemd";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

function env(exec: Exec = fakeExec([])): ServiceEnv & { home: string } {
	const ctx = testContext([]);
	ctxs.push(ctx);
	const home = ctx.cwd;
	return {
		env: { HOME: home, WARDEN_HOME: join(home, ".warden"), PATH: "/usr/bin:/bin" },
		exec,
		uid: 1000,
		sleep: async () => {},
		home,
	};
}

const SELF = ["/home/me/.local/bin/warden"];
const UNIT = `${SERVICE_LABEL}.service`;
const RUNNING = "LoadState=loaded\nActiveState=active\nMainPID=77\nExecMainStatus=0\n";
const FAILED = "LoadState=loaded\nActiveState=failed\nMainPID=0\nExecMainStatus=1\n";
const STOPPED = "LoadState=loaded\nActiveState=inactive\nMainPID=0\nExecMainStatus=0\n";

describe("systemdUnit", () => {
	const unitOf = (s: ServiceEnv, self: readonly string[] = SELF) =>
		systemdUnit({ self, paths: systemdPaths(s.env), env: s.env });

	test("runs host uplink with the token file and logs where the LaunchAgent does", () => {
		const s = env();
		expect(systemdPaths(s.env).unit).toBe(join(s.home, ".config/systemd/user/nz.co.warden.host-uplink.service"));
		const unit = unitOf(s);
		expect(unit).toContain(
			`ExecStart="/home/me/.local/bin/warden" "host" "uplink" "--token-file" "${s.home}/.warden/hosts/uplink.token"`
		);
		expect(unit).toContain(`StandardOutput=append:${s.home}/.warden/logs/host-uplink.log`);
		expect(unit).toContain(`StandardError=append:${s.home}/.warden/logs/host-uplink.err.log`);
		expect(unit).toContain("WantedBy=default.target");
	});

	test("restarted after a crash or an update, never after exit 0, and never given up on", () => {
		const lines = unitOf(env()).split("\n");
		expect(lines).toContain("Restart=on-failure");
		expect(lines).toContain("RestartSec=10");
		expect(lines).toContain("StartLimitIntervalSec=0");
		expect(lines).toContain("TimeoutStopSec=120");
	});

	test("emulators outlive a restart, and one the kernel kills for memory does not stop the uplink", () => {
		const lines = unitOf(env()).split("\n");
		expect(lines).toContain("KillMode=process");
		expect(lines).toContain("OOMPolicy=continue");
	});

	test("names itself, so the uplink knows something restarts it after an update", () => {
		expect(unitOf(env())).toContain(`Environment="WARDEN_HOST_SERVICE=${SERVICE_LABEL}"`);
	});

	test("copies the tool variables, never a token or a registry with a login", () => {
		const s = env();
		s.env.ANDROID_HOME = "/home/me/Android/Sdk";
		s.env.WARDEN_TOKEN = "wdt_secret";
		s.env.WARDEN_NPM_REGISTRY = "https://me:hunter2@npm.example.test";
		const unit = unitOf(s);
		expect(unit).toContain('Environment="PATH=/usr/bin:/bin"');
		expect(unit).toContain('Environment="ANDROID_HOME=/home/me/Android/Sdk"');
		expect(unit).not.toContain("wdt_secret");
		expect(unit).not.toContain("hunter2");
	});

	test("quotes, backslashes, % and $ reach warden as they are", () => {
		const s = env();
		s.env.PATH = '/a b:/50%:/$x:/q"\\';
		const unit = unitOf(s, ["/opt/my warden", "/src/$x/50%.ts"]);
		expect(unit).toContain('ExecStart="/opt/my warden" "/src/$$x/50%%.ts" "host"');
		expect(unit).toContain('Environment="PATH=/a b:/50%%:/$x:/q\\"\\\\"');
	});

	test("a line break in a value cannot add a directive", () => {
		const s = env();
		s.env.ANDROID_HOME = "/sdk\nExecStartPre=/bin/evil";
		const lines = unitOf(s).split("\n");
		expect(lines.filter((l) => l.startsWith("ExecStartPre"))).toEqual([]);
	});
});

test("parseSystemctlShow: running, stopped, failed, missing", () => {
	expect(parseSystemctlShow(RUNNING)).toEqual({ kind: "running", pid: 77 });
	expect(parseSystemctlShow(STOPPED)).toEqual({ kind: "stopped", lastExit: 0 });
	expect(parseSystemctlShow(FAILED)).toEqual({ kind: "stopped", lastExit: 1 });
	expect(parseSystemctlShow("LoadState=not-found\nActiveState=inactive\nMainPID=0\n")).toEqual({
		kind: "not-installed",
	});
});

describe("systemdProblem", () => {
	test("none with a user manager; found through the user's runtime dir when the shell names none (su, sudo -u)", async () => {
		const seen: Array<ExecOptions | undefined> = [];
		const s = env(async (_cmd, opts) => {
			seen.push(opts);
			return { exitCode: 0, stdout: "", stderr: "" };
		});
		expect(await systemdProblem(s)).toBeUndefined();
		expect(seen[0]?.env).toEqual({ XDG_RUNTIME_DIR: "/run/user/1000" });
	});

	test("no systemctl, and no user manager, each say what to do", async () => {
		expect(await systemdProblem(env())).toContain("--no-service");
		const down = env(fakeExec([["systemctl", { exitCode: 1, stderr: "Failed to connect to bus" }]]));
		const problem = await systemdProblem(down);
		expect(problem).toContain("Failed to connect to bus");
		expect(problem).toContain("sudo loginctl enable-linger");
	});

	test("under WSL it names the setting that turns systemd on", async () => {
		const s = env();
		s.env.WSL_DISTRO_NAME = "Ubuntu";
		expect(await systemdProblem(s)).toContain("/etc/wsl.conf");
	});
});

describe("the unit's life", () => {
	test("install writes it 0644 and makes the logs dir", () => {
		const { unit, logDir } = installUnit(env(), SELF);
		expect(statSync(unit).mode & 0o777).toBe(0o644);
		expect(existsSync(logDir)).toBe(true);
		expect(readFileSync(unit, "utf8")).toContain("[Service]");
	});

	test("its environment reads back as it was written, not as this shell has it", () => {
		const s = env();
		expect(unitEnvironment(s.env)).toBeUndefined();
		const PATH = '/a b:/50%:/$x:/q"\\n';
		installUnit({ ...s, env: { ...s.env, PATH, ANDROID_HOME: "/old/sdk" } }, SELF);
		expect(unitEnvironment({ ...s.env, ANDROID_HOME: "/new/sdk" })).toMatchObject({ PATH, ANDROID_HOME: "/old/sdk" });
	});

	test("start reloads, enables for the next boot, restarts onto the unit as written, then says how it is", async () => {
		const calls: string[][] = [];
		const handlers: Parameters<typeof fakeExec>[0] = [
			["systemctl --user show", { stdout: RUNNING }],
			["systemctl", {}],
		];
		const s = env(fakeExec(handlers, calls));
		installUnit(s, SELF);
		expect(await startUnit(s)).toEqual({ success: true, data: { kind: "running", pid: 77 } });
		expect(calls.slice(0, 3)).toEqual([
			["systemctl", "--user", "daemon-reload"],
			["systemctl", "--user", "enable", UNIT],
			["systemctl", "--user", "restart", UNIT],
		]);
	});

	test("start without a unit, and a refused start, are errors", async () => {
		expect(await startUnit(env())).toMatchObject({ success: false, error: expect.stringContaining("host enroll") });
		const s = env(
			fakeExec([
				["systemctl --user restart", { exitCode: 1, stderr: "Unit is masked." }],
				["systemctl", {}],
			])
		);
		installUnit(s, SELF);
		expect(await startUnit(s)).toMatchObject({ success: false, error: expect.stringContaining("Unit is masked.") });
	});

	test("status: not installed with no unit file, then what systemd says, not-loaded when it does not answer", async () => {
		const s = env(fakeExec([["systemctl --user show", { stdout: RUNNING }]]));
		expect(await unitStatus(s)).toEqual({ kind: "not-installed" });
		installUnit(s, SELF);
		expect(await unitStatus(s)).toEqual({ kind: "running", pid: 77 });
		expect(await unitStatus({ ...s, exec: fakeExec([]) })).toEqual({ kind: "not-loaded" });
	});

	test("stop leaves the unit installed", async () => {
		const s = env(
			fakeExec([
				["systemctl --user show", { stdout: STOPPED }],
				["systemctl", {}],
			])
		);
		const { unit } = installUnit(s, SELF);
		expect(await stopUnit(s)).toEqual({ success: true, data: { kind: "stopped", lastExit: 0 } });
		expect(existsSync(unit)).toBe(true);
	});

	test("uninstall disables, stops and deletes it; with none installed nothing runs (--no-service, no systemd)", async () => {
		const calls: string[][] = [];
		const s = env(fakeExec([["systemctl", {}]], calls));
		expect(await uninstallUnit(s)).toEqual({ success: true, data: { kind: "not-installed" } });
		expect(calls).toEqual([]);
		const { unit } = installUnit(s, SELF);
		expect(await uninstallUnit(s)).toEqual({ success: true, data: { kind: "not-installed" } });
		expect(existsSync(unit)).toBe(false);
		expect(calls[0]).toEqual(["systemctl", "--user", "disable", "--now", UNIT]);
	});
});

describe("linger", () => {
	test("already on: left alone. Off: asked for without a password prompt", async () => {
		const calls: string[][] = [];
		expect(await enableLinger(env(fakeExec([["loginctl show-user", { stdout: "yes\n" }]], calls)))).toBe(true);
		expect(calls).toHaveLength(1);
		calls.length = 0;
		const handlers: Parameters<typeof fakeExec>[0] = [
			["loginctl show-user", { stdout: "no\n" }],
			["loginctl", {}],
		];
		expect(await enableLinger(env(fakeExec(handlers, calls)))).toBe(true);
		expect(calls[1]).toEqual(["loginctl", "--no-ask-password", "enable-linger"]);
	});

	test("refused: false, and the command to run names the user", async () => {
		const refused = fakeExec([["loginctl --no-ask-password", { exitCode: 1, stderr: "Access denied" }]]);
		expect(await enableLinger(env(refused))).toBe(false);
		expect(lingerCommand({ USER: "ci" })).toBe("sudo loginctl enable-linger ci");
	});
});
