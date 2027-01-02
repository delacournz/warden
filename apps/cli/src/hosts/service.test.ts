import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunExec } from "@delacour/warden-core/exec";
import { fakeExec } from "../testing";
import {
	installedEnvironment,
	installService,
	parseLaunchctlPrint,
	type ServiceEnv,
	servicePaths,
	servicePlist,
	serviceStatus,
	startService,
	stopService,
	uninstallService,
} from "./service";
import { SERVICE_LABEL } from "./service-label";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function env(exec = fakeExec([])): ServiceEnv & { home: string } {
	const home = mkdtempSync(join(tmpdir(), "warden-service-"));
	dirs.push(home);
	return {
		env: { HOME: home, WARDEN_HOME: join(home, ".warden"), PATH: "/opt/homebrew/bin:/usr/bin:/bin" },
		exec,
		uid: 501,
		home,
	};
}

const SELF = ["/Users/me/.local/bin/warden"];

describe("servicePlist", () => {
	test("runs host uplink with the token file, KeepAlive, logs under $WARDEN_HOME/logs", () => {
		const s = env();
		const paths = servicePaths(s.env);
		const xml = servicePlist({ self: SELF, paths, env: s.env });
		expect(paths.plist).toBe(join(s.home, "Library/LaunchAgents/nz.co.warden.host-uplink.plist"));
		expect(xml).toContain("<key>Label</key>\n\t<string>nz.co.warden.host-uplink</string>");
		expect(xml).toContain(
			[
				"<key>ProgramArguments</key>",
				"\t<array>",
				"\t\t<string>/Users/me/.local/bin/warden</string>",
				"\t\t<string>host</string>",
				"\t\t<string>uplink</string>",
				"\t\t<string>--token-file</string>",
				`\t\t<string>${join(s.home, ".warden/hosts/uplink.token")}</string>`,
				"\t</array>",
			].join("\n")
		);
		// restarted after a crash (non-zero exit), not after a final relay close (exit 0): no restart loop, no two Macs fighting
		expect(xml).toContain("<key>KeepAlive</key>\n\t<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>");
		expect(xml).toContain("<key>RunAtLoad</key>\n\t<true/>");
		expect(xml).toContain(`<string>${join(s.home, ".warden/logs/host-uplink.log")}</string>`);
		expect(xml).toContain(`<string>${join(s.home, ".warden/logs/host-uplink.err.log")}</string>`);
		expect(xml).toContain("<key>WARDEN_HOME</key>\n\t\t<string>");
		expect(xml).toContain("<key>PATH</key>\n\t\t<string>/opt/homebrew/bin:/usr/bin:/bin</string>");
		expect(xml).toStartWith('<?xml version="1.0" encoding="UTF-8"?>');
	});

	test("gives a stopped uplink two minutes: launchd's own limit is seconds, too short for a running install", () => {
		const s = env();
		expect(servicePlist({ self: SELF, paths: servicePaths(s.env), env: s.env })).toContain(
			"<key>ExitTimeOut</key>\n\t<integer>120</integer>"
		);
	});

	test("copies the tool variables a served warden needs, JAVA_HOME included", () => {
		const s = env();
		const xml = servicePlist({ self: SELF, paths: servicePaths(s.env), env: { ...s.env, JAVA_HOME: "/jdk" } });
		expect(xml).toContain("<key>JAVA_HOME</key>\n\t\t<string>/jdk</string>");
	});

	test("passes the npm registry on, for the runner's own updates, but never one that carries a login", () => {
		const s = env();
		const plist = (url: string) =>
			servicePlist({ self: SELF, paths: servicePaths(s.env), env: { ...s.env, WARDEN_NPM_REGISTRY: url } });
		expect(plist("https://npm.example.test")).toContain(
			"<key>WARDEN_NPM_REGISTRY</key>\n\t\t<string>https://npm.example.test</string>"
		);
		expect(plist("https://me:secret@npm.example.test")).not.toContain("secret");
	});

	test("carries WARDEN_EPHEMERAL when it is set, since members' commands run with the agent's environment", () => {
		const s = env();
		const of = (value?: string) =>
			servicePlist({ self: SELF, paths: servicePaths(s.env), env: { ...s.env, WARDEN_EPHEMERAL: value } });
		expect(of("0")).toContain("<key>WARDEN_EPHEMERAL</key>\n\t\t<string>0</string>");
		expect(of()).not.toContain("WARDEN_EPHEMERAL");
	});

	test("carries ANDROID_AVD_HOME when it is set, so AVDs outside ~/.android are found", () => {
		const s = env();
		const of = (value?: string) =>
			servicePlist({ self: SELF, paths: servicePaths(s.env), env: { ...s.env, ANDROID_AVD_HOME: value } });
		expect(of("/data/avd")).toContain("<key>ANDROID_AVD_HOME</key>\n\t\t<string>/data/avd</string>");
		expect(of()).not.toContain("ANDROID_AVD_HOME");
	});

	test("carries WARDEN_GOLDEN when it is set, so a runner can be told to make no golden simulators", () => {
		const s = env();
		const of = (value?: string) =>
			servicePlist({ self: SELF, paths: servicePaths(s.env), env: { ...s.env, WARDEN_GOLDEN: value } });
		expect(of("0")).toContain("<key>WARDEN_GOLDEN</key>\n\t\t<string>0</string>");
		expect(of()).not.toContain("WARDEN_GOLDEN");
	});

	test.skipIf(process.platform !== "darwin")("the installed environment is read back, edits included", async () => {
		const s = env(bunExec);
		expect(await installedEnvironment(s)).toEqual({});
		const { plist } = installService({ ...s, env: { ...s.env, WARDEN_EPHEMERAL: "0" } }, SELF);
		const written = { PATH: "/opt/homebrew/bin:/usr/bin:/bin", WARDEN_HOME: join(s.home, ".warden") };
		expect(await installedEnvironment(s)).toEqual({ ...written, WARDEN_EPHEMERAL: "0" });
		await bunExec(["plutil", "-replace", "EnvironmentVariables.WARDEN_EPHEMERAL", "-string", "1", plist]);
		expect((await installedEnvironment(s)).WARDEN_EPHEMERAL).toBe("1");
	});

	test("escapes XML and never copies a token from the environment", () => {
		const s = env();
		const xml = servicePlist({
			self: ["/Users/a&b/<warden>"],
			paths: servicePaths(s.env),
			env: { ...s.env, WARDEN_HOST_TOKEN: "whc_secret", WARDEN_TOKEN: "x" },
		});
		expect(xml).toContain("<string>/Users/a&amp;b/&lt;warden&gt;</string>");
		expect(xml).not.toContain("whc_secret");
		expect(xml).not.toContain("WARDEN_HOST_TOKEN");
	});
});

describe("parseLaunchctlPrint", () => {
	test("running with a pid", () => {
		const out = `gui/501/nz.co.warden.host-uplink = {\n\tactive count = 1\n\tstate = running\n\tpid = 4242\n\tlast exit code = (never exited)\n}`;
		expect(parseLaunchctlPrint(out)).toEqual({ kind: "running", pid: 4242 });
	});
	test("loaded but not running, with the last exit code", () => {
		expect(parseLaunchctlPrint("\tstate = not running\n\tlast exit code = 1\n")).toEqual({
			kind: "stopped",
			lastExit: 1,
		});
		expect(parseLaunchctlPrint("\tstate = waiting\n")).toEqual({ kind: "stopped" });
	});
});

describe("service lifecycle", () => {
	test("status: not installed, then installed but not loaded, then running", async () => {
		const calls: string[][] = [];
		const s = env(
			fakeExec(
				[["launchctl print gui/501/nz.co.warden.host-uplink", { exitCode: 113, stderr: "Could not find service" }]],
				calls
			)
		);
		expect(await serviceStatus(s)).toEqual({ kind: "not-installed" });
		installService(s, SELF);
		expect(await serviceStatus(s)).toEqual({ kind: "not-loaded" });
		const running = { ...s, exec: fakeExec([["launchctl print", { stdout: "\tstate = running\n\tpid = 7\n" }]]) };
		expect(await serviceStatus(running)).toEqual({ kind: "running", pid: 7 });
		expect(calls[0]).toEqual(["launchctl", "print", `gui/501/${SERVICE_LABEL}`]);
	});

	test("install writes the plist 0644 and makes the logs dir", () => {
		const s = env();
		const paths = installService(s, SELF);
		expect(existsSync(paths.plist)).toBe(true);
		expect(statSync(paths.plist).mode & 0o777).toBe(0o644);
		expect(existsSync(paths.logDir)).toBe(true);
		expect(readFileSync(paths.plist, "utf8")).toContain("host-uplink.log");
	});

	test("start bootstraps the plist into the GUI domain", async () => {
		const calls: string[][] = [];
		const s = env(
			fakeExec(
				[
					["launchctl bootstrap", {}],
					["launchctl print", { stdout: "\tstate = running\n\tpid = 9\n" }],
				],
				calls
			)
		);
		installService(s, SELF);
		expect((await startService(s)).success).toBe(true);
		expect(calls[0]).toEqual(["launchctl", "bootstrap", "gui/501", servicePaths(s.env).plist]);
		expect(calls.map((c) => c[1])).toEqual(["bootstrap", "print"]);
	});

	/** launchd with the job loaded: `bootstrap` is refused until `bootout`, and `exiting` more times after it. */
	function loadedLaunchd(exiting: number, bootoutExit = 0) {
		const verbs: string[] = [];
		let loaded = true;
		let left = exiting;
		const exec: ServiceEnv["exec"] = async (cmd) => {
			const verb = cmd[1] ?? "";
			verbs.push(verb);
			if (verb === "bootout") {
				loaded = false;
				return { exitCode: bootoutExit, stdout: "", stderr: "" };
			}
			if (verb === "bootstrap" && (loaded || left-- > 0)) {
				return { exitCode: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
			}
			return { exitCode: 0, stdout: verb === "print" ? "\tstate = running\n\tpid = 9\n" : "", stderr: "" };
		};
		return { exec, verbs };
	}

	test("start of a loaded service boots it out first: a kickstart would keep the plist launchd already read", async () => {
		const s = env();
		installService(s, SELF);
		const { exec, verbs } = loadedLaunchd(2);
		let waits = 0;
		const sleep = async () => {
			waits++;
		};
		expect(await startService({ ...s, exec, sleep })).toEqual({ success: true, data: { kind: "running", pid: 9 } });
		expect(verbs).toEqual(["bootstrap", "print", "bootout", "bootstrap", "bootstrap", "bootstrap", "print"]);
		expect(waits).toBe(2);
	});

	test("bootout exits 36 while the old process is still ending: start waits for it, stop is done", async () => {
		const s = env();
		installService(s, SELF);
		const { exec, verbs } = loadedLaunchd(3, 36);
		expect(await startService({ ...s, exec, sleep: async () => {} })).toEqual({
			success: true,
			data: { kind: "running", pid: 9 },
		});
		expect(verbs.filter((verb) => verb === "bootstrap")).toHaveLength(5);
		expect(await stopService({ ...s, exec })).toEqual({ success: true, data: { kind: "not-loaded" } });
	});

	test("start waits longer than launchd gives the old process", async () => {
		const s = env();
		installService(s, SELF);
		let waited = 0;
		const { exec } = loadedLaunchd(Number.POSITIVE_INFINITY);
		const sleep = async (ms: number) => {
			waited += ms;
		};
		expect((await startService({ ...s, exec, sleep })).success).toBe(false);
		expect(waited).toBeGreaterThan(120_000);
	});

	test("start says so when the old process never goes away", async () => {
		const s = env();
		installService(s, SELF);
		const { exec } = loadedLaunchd(Number.POSITIVE_INFINITY);
		const started = await startService({ ...s, exec, sleep: async () => {} });
		expect(started).toEqual({ success: false, error: expect.stringContaining("bootstrap failed (exit 5)") });
	});

	test("start waits for the process to come up before saying how it is", async () => {
		const starting = "\tstate = spawn scheduled\n\tlast exit code = 0\n";
		const started = async (upAfter: number) => {
			const s = env();
			installService(s, ["/x"]);
			let waits = 0;
			const exec: ServiceEnv["exec"] = async (cmd) => ({
				exitCode: 0,
				stdout: cmd[1] === "print" ? (waits >= upAfter ? "\tstate = running\n\tpid = 9\n" : starting) : "",
				stderr: "",
			});
			const sleep = async () => {
				waits++;
			};
			return { result: await startService({ ...s, exec, sleep }), waits };
		};
		expect(await started(0)).toEqual({ result: { success: true, data: { kind: "running", pid: 9 } }, waits: 0 });
		expect(await started(3)).toEqual({ result: { success: true, data: { kind: "running", pid: 9 } }, waits: 3 });
		const never = await started(Number.POSITIVE_INFINITY);
		expect(never.result).toEqual({ success: true, data: { kind: "stopped", lastExit: 0 } });
		expect(never.waits).toBeLessThan(30);
	});

	test("start without a plist fails with what to run", async () => {
		const s = env();
		const started = await startService(s);
		expect(started).toEqual({ success: false, error: expect.stringContaining("warden host enroll") });
	});

	test("start reports a bootstrap that fails for real", async () => {
		const s = env(
			fakeExec([
				["launchctl bootstrap", { exitCode: 5, stderr: "Bootstrap failed: 5: Input/output error" }],
				["launchctl print", { exitCode: 113 }],
			])
		);
		installService(s, SELF);
		const started = await startService(s);
		expect(started.success).toBe(false);
		if (!started.success) expect(started.error).toContain("Input/output error");
	});

	test("stop boots the service out (KeepAlive would restart a killed one); not loaded is fine", async () => {
		const calls: string[][] = [];
		const s = env(fakeExec([["launchctl bootout", { exitCode: 3, stderr: "No such process" }]], calls));
		installService(s, SELF);
		expect((await stopService(s)).success).toBe(true);
		expect(calls).toEqual([["launchctl", "bootout", `gui/501/${SERVICE_LABEL}`]]);
	});

	test("uninstall stops it and deletes the plist", async () => {
		const s = env(fakeExec([["launchctl bootout", {}]]));
		const paths = installService(s, SELF);
		expect((await uninstallService(s)).success).toBe(true);
		expect(existsSync(paths.plist)).toBe(false);
	});
});
