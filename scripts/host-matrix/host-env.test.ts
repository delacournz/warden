import { describe, expect, test } from "bun:test";
import { hostEnvFile, missingToolEnv, pickHostEnv, pickToolEnv } from "./host-env";

const TOOLS = {
	PATH: "/a",
	DEVELOPER_DIR: "/x",
	ANDROID_HOME: "/sdk",
	ANDROID_SDK_ROOT: "/sdk",
	JAVA_HOME: "/j",
};

describe("pickHostEnv", () => {
	test("never restores the tool env: handing it to the served warden is host attach's job", () => {
		expect(pickHostEnv(TOOLS)).toEqual({});
	});

	test("keeps the listed names with string values, never a token or a WARDEN_HOME override", () => {
		const env = { DO_NOT_TRACK: "1", NPM_TOKEN: "t", WARDEN_HOME: "/x", WARDEN_AUTO_GC: 3 };
		expect(pickHostEnv(env)).toEqual({ DO_NOT_TRACK: "1" });
		expect(pickHostEnv(null)).toEqual({});
		expect(pickHostEnv("PATH")).toEqual({});
	});

	test("carries WARDEN_GOLDEN to the served warden", () => {
		expect(pickHostEnv({ WARDEN_GOLDEN: "0" })).toEqual({ WARDEN_GOLDEN: "0" });
	});
});

describe("the tool env check", () => {
	test("expects every tool variable the attaching shell set, and no empty one", () => {
		expect(pickToolEnv({ ...TOOLS, JAVA_HOME: "", NPM_TOKEN: "t" })).toEqual({
			PATH: "/a",
			DEVELOPER_DIR: "/x",
			ANDROID_HOME: "/sdk",
			ANDROID_SDK_ROOT: "/sdk",
		});
	});

	test("the file holds what to restore apart from what to expect", () => {
		expect(hostEnvFile({ PATH: "/a", DO_NOT_TRACK: "1" })).toEqual({
			restore: { DO_NOT_TRACK: "1" },
			expect: { PATH: "/a" },
		});
	});

	test("names each variable a session lacks or has another value for", () => {
		const file = { expect: { PATH: "/a", DEVELOPER_DIR: "/x", ANDROID_HOME: "/sdk" } };
		expect(missingToolEnv(file, { PATH: "/usr/bin", ANDROID_HOME: "/sdk" })).toEqual(["PATH", "DEVELOPER_DIR"]);
		expect(missingToolEnv(file, { PATH: "/a", DEVELOPER_DIR: "/x", ANDROID_HOME: "/sdk" })).toEqual([]);
		expect(missingToolEnv(null, {})).toEqual([]);
	});
});
