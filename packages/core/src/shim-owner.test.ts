import { describe, expect, test } from "bun:test";
import { invokingPid, launchedPid, SHIM_PID_ENV, SHIM_PPID_ENV, shimChildEnv } from "./shim-owner";

describe("shimChildEnv", () => {
	test("hands the binary the shim's own pid and the shell that ran it", () => {
		expect(shimChildEnv({ PATH: "/bin" }, 700, 42)).toEqual({
			PATH: "/bin",
			[SHIM_PID_ENV]: "700",
			[SHIM_PPID_ENV]: "42",
		});
	});

	test("replaces values a parent warden handed down", () => {
		const env = shimChildEnv({ [SHIM_PID_ENV]: "1", [SHIM_PPID_ENV]: "2" }, 700, 42);
		expect(env[SHIM_PID_ENV]).toBe("700");
		expect(env[SHIM_PPID_ENV]).toBe("42");
	});
});

describe("invokingPid", () => {
	test("no shim: the parent is the invoking shell", () => {
		expect(invokingPid({}, 50)).toBe(50);
	});

	test("run by the npm shim: the shim's parent is the invoking shell", () => {
		expect(invokingPid({ [SHIM_PID_ENV]: "50", [SHIM_PPID_ENV]: "42" }, 50)).toBe(42);
	});

	test("a warden started by warden inherits the env but not the shim as parent: its own parent stands", () => {
		expect(invokingPid({ [SHIM_PID_ENV]: "50", [SHIM_PPID_ENV]: "42" }, 900)).toBe(900);
	});

	test("malformed values are ignored", () => {
		expect(invokingPid({ [SHIM_PID_ENV]: "50", [SHIM_PPID_ENV]: "x" }, 50)).toBe(50);
		expect(invokingPid({ [SHIM_PID_ENV]: "50", [SHIM_PPID_ENV]: "0" }, 50)).toBe(50);
		expect(invokingPid({ [SHIM_PID_ENV]: "50", [SHIM_PPID_ENV]: "-3" }, 50)).toBe(50);
		expect(invokingPid({ [SHIM_PID_ENV]: "", [SHIM_PPID_ENV]: "42" }, 50)).toBe(50);
	});
});

describe("launchedPid", () => {
	test("no shim: this process", () => {
		expect(launchedPid({}, 700, 50)).toBe(700);
	});

	test("run by the npm shim: the shim", () => {
		expect(launchedPid({ [SHIM_PID_ENV]: "50", [SHIM_PPID_ENV]: "42" }, 700, 50)).toBe(50);
	});

	test("a warden started by warden (inherited env, another parent): this process", () => {
		expect(launchedPid({ [SHIM_PID_ENV]: "50", [SHIM_PPID_ENV]: "42" }, 700, 900)).toBe(700);
	});
});
