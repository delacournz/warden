import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Exec } from "@delacour/warden-core/exec";
import { type TestContext, testContext } from "../testing";
import { servicePaths } from "./service";
import {
	detachedRunning,
	installSystemdUnit,
	supervisorPidPath,
	systemdRunning,
	systemdUnit,
	systemdUnitPath,
	systemdUsable,
	uninstallSystemdUnit,
} from "./service-linux";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

/** A temp `HOME` and `WARDEN_HOME`. */
function home(): TestContext["env"] {
	const ctx = testContext([]);
	ctxs.push(ctx);
	return ctx.env;
}

type Answer = { exitCode: number; stdout?: string; stderr?: string };

function fake(answers: (line: string) => Answer): { exec: Exec; calls: string[] } {
	const calls: string[] = [];
	const exec: Exec = async (cmd) => {
		calls.push(cmd.join(" "));
		return { stdout: "", stderr: "", ...answers(cmd.join(" ")) };
	};
	return { exec, calls };
}

const SELF = ["/usr/local/bin/warden"];

describe("systemdUnit", () => {
	const env = {
		HOME: "/home/r",
		WARDEN_HOME: "/home/r/.warden",
		PATH: "/usr/bin",
		ANDROID_HOME: '/opt/my sdk/100%/"x"/$y',
		WARDEN_CAPACITY: "on",
		WARDEN_CAPACITY_HEADROOM_GB: "4",
		WARDEN_HOST_TOKEN: "whc_secret",
		WARDEN_TOKEN: "wt_secret",
		SSH_AUTH_SOCK: "/tmp/agent",
	};
	const unit = systemdUnit({ self: SELF, paths: servicePaths(env), env });

	test("runs the uplink from its credential file, restarted after a crash but not after exit 0", () => {
		expect(unit).toContain(
			'ExecStart="/usr/local/bin/warden" "host" "uplink" "--token-file" "/home/r/.warden/hosts/uplink.token"\n'
		);
		expect(unit).toContain("\nRestart=on-failure\n");
		expect(unit).not.toContain("Restart=always");
		expect(unit).toContain("\nRestartSec=10\n");
		expect(unit).toContain("\nWantedBy=default.target\n");
	});

	test("a restart of the uplink leaves the emulators it started running", () => {
		expect(unit).toContain("\nKillMode=process\n");
	});

	test("only the LaunchAgent's env allow-list, and no secret", () => {
		const keys = [...unit.matchAll(/^Environment="([A-Z_]+)=/gm)].map((m) => m[1]);
		expect(keys).toEqual(["PATH", "ANDROID_HOME", "WARDEN_HOME", "WARDEN_CAPACITY", "WARDEN_CAPACITY_HEADROOM_GB"]);
		expect(unit).not.toMatch(/whc_|wre_|wt_secret|WARDEN_HOST_TOKEN|SSH_AUTH_SOCK/);
	});

	test("values are quoted and systemd's specifiers escaped", () => {
		expect(unit).toContain('Environment="ANDROID_HOME=/opt/my sdk/100%%/\\"x\\"/$y"\n');
		const odd = systemdUnit({ self: ["/opt/a b/$x/100%/warden"], paths: servicePaths(env), env });
		expect(odd).toContain('ExecStart="/opt/a b/$$x/100%%/warden" ');
	});

	test("logs beside the other warden logs", () => {
		expect(unit).toContain("StandardOutput=append:/home/r/.warden/logs/host-uplink.log\n");
		expect(unit).toContain("StandardError=append:/home/r/.warden/logs/host-uplink.err.log\n");
	});
});

test("the unit path follows the injected HOME and XDG_CONFIG_HOME", () => {
	expect(systemdUnitPath({ HOME: "/home/r" })).toBe("/home/r/.config/systemd/user/warden-host-uplink.service");
	expect(systemdUnitPath({ HOME: "/home/r", XDG_CONFIG_HOME: "/cfg" })).toBe(
		"/cfg/systemd/user/warden-host-uplink.service"
	);
});

describe("systemdUsable", () => {
	const usable = (answers: (line: string) => Answer) => {
		const f = fake(answers);
		return { ...f, result: systemdUsable({ env: {}, exec: f.exec, uid: 1000 }) };
	};

	test("a user bus and lingering on", async () => {
		const u = usable((l) => ({ exitCode: 0, stdout: l.startsWith("loginctl show-user") ? "Linger=yes\n" : "" }));
		expect(await u.result).toBe(true);
		expect(u.calls).not.toContain("loginctl --no-ask-password enable-linger 1000");
	});

	test("no user bus (or no systemd): not usable, linger untouched", async () => {
		const u = usable(() => ({ exitCode: 1 }));
		expect(await u.result).toBe(false);
		expect(u.calls).toEqual(["systemctl --user show-environment"]);
	});

	test("lingering off is turned on, so the unit outlives the ssh session that made it", async () => {
		let lingering = false;
		const u = usable((l) => {
			if (l.includes("enable-linger")) lingering = true;
			return { exitCode: 0, stdout: l.startsWith("loginctl show-user") ? `Linger=${lingering ? "yes" : "no"}` : "" };
		});
		expect(await u.result).toBe(true);
	});

	test("lingering refused: not usable", async () => {
		const u = usable((l) =>
			l.includes("enable-linger")
				? { exitCode: 1 }
				: { exitCode: 0, stdout: l.startsWith("loginctl show-user") ? "Linger=no\n" : "" }
		);
		expect(await u.result).toBe(false);
	});
});

test.each<[string, boolean]>([
	["active", true],
	["activating", true],
	["reloading", true],
	["inactive", false],
	["failed", false],
	["", false],
])("is-active %p counts as running: %p", async (state, running) => {
	const f = fake(() => ({ exitCode: state === "active" ? 0 : 3, stdout: `${state}\n` }));
	expect(await systemdRunning({ env: {}, exec: f.exec, uid: 1 })).toBe(running);
});

test("uninstall disables and removes the unit; with none it runs nothing", async () => {
	const env = home();
	const f = fake(() => ({ exitCode: 0 }));
	const s = { env, exec: f.exec, uid: 1 };
	expect((await uninstallSystemdUnit(s)).success).toBe(true);
	expect(f.calls).toEqual([]);
	installSystemdUnit(s, SELF);
	expect(existsSync(systemdUnitPath(env))).toBe(true);
	expect((await uninstallSystemdUnit(s)).success).toBe(true);
	expect(f.calls).toEqual([
		"systemctl --user disable --now warden-host-uplink.service",
		"systemctl --user daemon-reload",
	]);
	expect(existsSync(systemdUnitPath(env))).toBe(false);
});

describe("detachedRunning", () => {
	const world = (os: NodeJS.Platform, stdout: string) => {
		const env = home();
		mkdirSync(join(env.WARDEN_HOME ?? "", "hosts"), { recursive: true });
		writeFileSync(supervisorPidPath(env), "77\n");
		const f = fake(() => ({ exitCode: 0, stdout }));
		return { ...f, pid: detachedRunning({ env, exec: f.exec, os }) };
	};

	test("Linux reads /proc, so a machine without ps works", async () => {
		const w = world("linux", ["warden", "host", "bootstrap", "--supervise", ""].join("\0"));
		expect(await w.pid).toBe(77);
		expect(w.calls).toEqual(["cat /proc/77/cmdline"]);
	});

	test("macOS asks ps", async () => {
		const w = world("darwin", "warden host bootstrap --supervise\n");
		expect(await w.pid).toBe(77);
		expect(w.calls).toEqual(["ps -p 77 -o command="]);
	});

	test("a pid reused by something else is not the supervisor", async () => {
		expect(await world("linux", "sleep\x0060\0").pid).toBeUndefined();
	});
});
