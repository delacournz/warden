import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ANDROID_ABI_CHECK,
	ANDROID_ABI_SHELL,
	abiForArch,
	androidAbi,
	androidAbiSalt,
	machineAbi,
	WARDEN_ANDROID_ABI_ENV,
} from "./android-abi";

describe("machineAbi", () => {
	test("arm64 (macOS, process.arch) and aarch64 (Linux uname) are arm64-v8a; anything else x86_64", () => {
		expect(machineAbi("arm64")).toBe("arm64-v8a");
		expect(machineAbi("aarch64")).toBe("arm64-v8a");
		expect(machineAbi("x86_64")).toBe("x86_64");
		expect(machineAbi("x64")).toBe("x86_64");
	});
});

describe("androidAbi", () => {
	test("the override wins when it is a supported ABI", () => {
		expect(androidAbi("x86_64", "arm64-v8a")).toEqual({ success: true, data: "arm64-v8a" });
		expect(androidAbi("aarch64", "x86_64")).toEqual({ success: true, data: "x86_64" });
	});

	test("unset or empty: the machine's own ABI", () => {
		expect(androidAbi("aarch64", undefined)).toEqual({ success: true, data: "arm64-v8a" });
		expect(androidAbi("x86_64", "")).toEqual({ success: true, data: "x86_64" });
	});

	test("anything else is refused, naming the variable and the choices", () => {
		const r = androidAbi("arm64", "armeabi-v7a");
		expect(r.success).toBe(false);
		if (!r.success) expect(r.error).toBe("WARDEN_ANDROID_ABI must be arm64-v8a or x86_64, got armeabi-v7a");
	});
});

describe("abiForArch", () => {
	test("a host's process.arch: arm64 → arm64-v8a, x64 → x86_64, unknown → undefined", () => {
		expect(abiForArch("arm64")).toBe("arm64-v8a");
		expect(abiForArch("x64")).toBe("x86_64");
		expect(abiForArch("ia32")).toBeUndefined();
		expect(abiForArch(undefined)).toBeUndefined();
	});
});

describe("androidAbiSalt", () => {
	test("unset, or the machine's own ABI: no salt (keys stay as they were)", () => {
		expect(androidAbiSalt({}, "arm64")).toEqual({ success: true, data: undefined });
		expect(androidAbiSalt({ [WARDEN_ANDROID_ABI_ENV]: "arm64-v8a" }, "arm64")).toEqual({
			success: true,
			data: undefined,
		});
		expect(androidAbiSalt({ [WARDEN_ANDROID_ABI_ENV]: "x86_64" }, "x64")).toEqual({ success: true, data: undefined });
	});

	test("another ABI than the machine's: abi:<abi>", () => {
		expect(androidAbiSalt({ [WARDEN_ANDROID_ABI_ENV]: "arm64-v8a" }, "x64")).toEqual({
			success: true,
			data: "abi:arm64-v8a",
		});
		expect(androidAbiSalt({ [WARDEN_ANDROID_ABI_ENV]: "x86_64" }, "arm64")).toEqual({
			success: true,
			data: "abi:x86_64",
		});
	});

	test("a bad value is an error", () => {
		expect(androidAbiSalt({ [WARDEN_ANDROID_ABI_ENV]: "mips" }, "x64").success).toBe(false);
	});
});

describe("the shell form agrees with androidAbi", () => {
	const dir = mkdtempSync(join(tmpdir(), "warden-abi-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	/** Runs the check + the ABI expression with a fake `uname` that prints `machine`. */
	function shell(machine: string, override?: string, sh = "sh"): { code: number; out: string; err: string } {
		const bin = join(dir, machine);
		rmSync(bin, { recursive: true, force: true });
		Bun.spawnSync(["mkdir", "-p", bin]);
		writeFileSync(join(bin, "uname"), `#!/bin/sh\necho ${machine}\n`);
		chmodSync(join(bin, "uname"), 0o755);
		const env: Record<string, string> = { PATH: `${bin}:/usr/bin:/bin` };
		if (override !== undefined) env[WARDEN_ANDROID_ABI_ENV] = override;
		const res = Bun.spawnSync([sh, "-c", `${ANDROID_ABI_CHECK} && echo ${ANDROID_ABI_SHELL}`], { env });
		return { code: res.exitCode, out: res.stdout.toString().trim(), err: res.stderr.toString().trim() };
	}

	test.each([
		["arm64", undefined],
		["aarch64", undefined],
		["x86_64", undefined],
		["x86_64", "arm64-v8a"],
		["arm64", "x86_64"],
	])("uname -m %s, override %s", (machine, override) => {
		const expected = androidAbi(machine, override);
		if (!expected.success) throw new Error(expected.error);
		expect(shell(machine, override)).toEqual({ code: 0, out: expected.data, err: "" });
	});

	/** Linux / WSL `sh` is dash, not bash: both must read the same ABI. */
	const shells = ["sh", "/bin/dash", "/bin/bash"].filter((sh) => sh === "sh" || existsSync(sh));

	test.each(shells)("%s agrees on every machine and override", (sh) => {
		for (const [machine, override] of [
			["aarch64", undefined],
			["arm64", undefined],
			["x86_64", undefined],
			["x86_64", "arm64-v8a"],
		] as const) {
			const expected = androidAbi(machine, override);
			if (!expected.success) throw new Error(expected.error);
			expect(shell(machine, override, sh)).toEqual({ code: 0, out: expected.data, err: "" });
		}
		expect(shell("arm64", "mips", sh).code).not.toBe(0);
	});

	test("a bad override fails the command before Gradle runs", () => {
		const r = shell("arm64", "armeabi-v7a");
		expect(r.code).not.toBe(0);
		expect(r.out).toBe("");
		expect(r.err).toBe("WARDEN_ANDROID_ABI must be arm64-v8a or x86_64, got armeabi-v7a");
	});
});
