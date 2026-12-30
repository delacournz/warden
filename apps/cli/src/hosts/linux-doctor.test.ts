import { describe, expect, test } from "bun:test";
import { fakeExec } from "../testing";
import { emulatorCheck, linuxChecks, wslKeepaliveCheck } from "./linux-doctor";
import { runsAsService, SERVICE_LABEL } from "./service";

const ENV = { ANDROID_HOME: "/sdk", USER: "ci" };
const ACCEL = "/sdk/emulator/emulator -accel-check";

describe("a Linux runner's own checks", () => {
	test("the emulator, asked whether it can use KVM", async () => {
		const ask = (exitCode: number, env: Record<string, string> = ENV) =>
			emulatorCheck({ env, exec: fakeExec([[ACCEL, { exitCode }]]) });
		expect(await ask(0)).toEqual({
			name: "android-emulator",
			ok: true,
			detail: "installed, with KVM acceleration",
		});
		expect(await ask(127)).toMatchObject({ warning: true, detail: expect.stringContaining("ANDROID_HOME") });
		expect(await ask(8)).toMatchObject({ warning: true, detail: expect.stringContaining("usermod -aG kvm ci") });
		expect(await ask(8, { ...ENV, WSL_DISTRO_NAME: "Ubuntu" })).toMatchObject({
			detail: expect.stringContaining("nestedVirtualization=true"),
		});
	});

	test("lingering off warns with the command; the Windows task is asked about in WSL only", async () => {
		const exec = fakeExec([
			[ACCEL, {}],
			["loginctl", { stdout: "no\n" }],
		]);
		const linux = await linuxChecks({ env: ENV, exec, uid: 1000 });
		expect(linux.map((c) => c.name)).toEqual(["android-emulator", "start-at-boot"]);
		expect(linux[1]).toMatchObject({ ok: true, warning: true, detail: expect.stringContaining("enable-linger ci") });
		const wsl = await linuxChecks({ env: { ...ENV, WSL_DISTRO_NAME: "Ubuntu" }, exec, uid: 1000 });
		expect(wsl.map((c) => c.name)).toEqual(["android-emulator", "start-at-boot", "wsl"]);
	});

	test("the Windows task keeps WSL running; without it, a warning", async () => {
		const there = fakeExec([["/mnt/c/Windows/System32/schtasks.exe /query /tn Warden runner", {}]]);
		expect(await wslKeepaliveCheck(there)).toMatchObject({
			ok: true,
			detail: expect.stringContaining("Warden runner"),
		});
		expect(await wslKeepaliveCheck(fakeExec([]))).toMatchObject({ warning: true });
	});
});

test("runsAsService: launchd's own variable, the systemd unit's, and neither", () => {
	expect(runsAsService({ XPC_SERVICE_NAME: SERVICE_LABEL })).toBe(true);
	expect(runsAsService({ WARDEN_HOST_SERVICE: SERVICE_LABEL })).toBe(true);
	expect(runsAsService({ XPC_SERVICE_NAME: "0" })).toBe(false);
});
