import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { type TestContext, testContext } from "../testing";
import { hostEnvPath, readHostEnv, saveHostEnv, withHostEnv } from "./host-env";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

/** A temp `WARDEN_HOME`. */
function home(): { WARDEN_HOME: string } {
	const ctx = testContext([]);
	ctxs.push(ctx);
	const dir = ctx.env.WARDEN_HOME ?? "";
	mkdirSync(dir, { recursive: true });
	return { WARDEN_HOME: dir };
}

const all = () => true;

describe("saveHostEnv", () => {
	test("saves only the tool names, mode 0600", () => {
		const base = home();
		const saved = saveHostEnv({
			...base,
			PATH: "/opt/tools:/usr/bin",
			ANDROID_HOME: "/sdk",
			JAVA_HOME: "/jdk",
			DEVELOPER_DIR: "/xcode",
			WARDEN_SESSION_ID: "s",
			WARDEN_TOKEN: "secret",
		});
		expect(saved.success).toBe(true);
		expect(readHostEnv(base)).toEqual({
			PATH: "/opt/tools:/usr/bin",
			ANDROID_HOME: "/sdk",
			JAVA_HOME: "/jdk",
			DEVELOPER_DIR: "/xcode",
		});
		expect(statSync(hostEnvPath(base)).mode & 0o777).toBe(0o600);
	});

	test("a later grant from a bare shell keeps the saved values and PATH dirs, system dirs last", () => {
		const base = home();
		saveHostEnv({ ...base, PATH: "/opt/brew/bin:/usr/bin:/bin", ANDROID_HOME: "/sdk" });
		saveHostEnv({ ...base, PATH: "/usr/bin:/bin:/extra" });
		expect(readHostEnv(base)).toEqual({ PATH: "/extra:/opt/brew/bin:/usr/bin:/bin", ANDROID_HOME: "/sdk" });
	});

	test("a grant from a Linux ssh shell keeps the saved order and puts the dirs ssh gives every session last", () => {
		const base = home();
		saveHostEnv({ ...base, PATH: "/opt/jdk21/bin:/usr/local/bin:/opt/sdk/platform-tools:/usr/bin:/bin" });
		saveHostEnv({
			...base,
			PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin",
		});
		expect(readHostEnv(base).PATH).toBe(
			"/opt/jdk21/bin:/usr/local/bin:/opt/sdk/platform-tools:/usr/local/sbin:/usr/games:/usr/local/games:/snap/bin:/usr/bin:/bin:/usr/sbin:/sbin"
		);
	});

	test("a person's grant after a bare one puts their new dirs first, and never reorders saved ones", () => {
		const base = home();
		saveHostEnv({ ...base, PATH: "/usr/local/bin:/usr/bin:/usr/games" });
		saveHostEnv({ ...base, PATH: "/opt/jdk21/bin:/usr/bin" });
		expect(readHostEnv(base).PATH).toBe("/opt/jdk21/bin:/usr/local/bin:/usr/games:/usr/bin");
		saveHostEnv({ ...base, PATH: "/usr/games:/usr/local/bin:/opt/jdk21/bin" });
		expect(readHostEnv(base).PATH).toBe("/opt/jdk21/bin:/usr/local/bin:/usr/games:/usr/bin");
	});

	test("a first grant keeps the shell's order, /usr/local/bin included", () => {
		const base = home();
		saveHostEnv({ ...base, PATH: "/usr/local/bin:/opt/tools:/usr/bin" });
		expect(readHostEnv(base).PATH).toBe("/usr/local/bin:/opt/tools:/usr/bin");
	});

	test("a new SDK variable replaces both saved ones", () => {
		const base = home();
		saveHostEnv({ ...base, ANDROID_HOME: "/old" });
		saveHostEnv({ ...base, ANDROID_SDK_ROOT: "/new" });
		expect(readHostEnv(base)).toEqual({ ANDROID_SDK_ROOT: "/new" });
	});

	test("drops empty and relative PATH entries", () => {
		const base = home();
		saveHostEnv({ ...base, PATH: ":.:node_modules/.bin:/a" });
		expect(readHostEnv(base).PATH).toBe("/a");
	});

	test("an environment with no tool variable writes nothing", () => {
		const base = home();
		expect(saveHostEnv(base).success).toBe(true);
		expect(() => statSync(hostEnvPath(base))).toThrow();
	});

	test("a failed write is an error result", () => {
		const base = home();
		mkdirSync(hostEnvPath(base), { recursive: true });
		expect(saveHostEnv({ ...base, PATH: "/a" }).success).toBe(false);
	});
});

describe("readHostEnv", () => {
	test("a missing or corrupt file is empty", () => {
		const base = home();
		expect(readHostEnv(base)).toEqual({});
		for (const text of ["not json", "null", "[1]", '"x"']) {
			writeFileSync(hostEnvPath(base), text);
			expect(readHostEnv(base)).toEqual({});
		}
	});

	test("names outside the tool list and non-strings are ignored", () => {
		const base = home();
		writeFileSync(
			hostEnvPath(base),
			JSON.stringify({ WARDEN_HOME: "/evil", WARDEN_HOST_OWNER: "x", CI: "1", JAVA_HOME: 3, ANDROID_HOME: "/sdk" })
		);
		expect(readHostEnv(base)).toEqual({ ANDROID_HOME: "/sdk" });
	});
});

describe("withHostEnv", () => {
	test("saved PATH dirs go first, the session's extra ones follow, system dirs last", () => {
		const env = withHostEnv({ PATH: "/usr/bin:/bin:/zshenv/bin" }, { PATH: "/brew:/usr/bin" }, all);
		expect(env.PATH).toBe("/brew:/zshenv/bin:/usr/bin:/bin");
	});

	test("the session's own variables win over saved ones", () => {
		const env = withHostEnv({ JAVA_HOME: "/now" }, { JAVA_HOME: "/then", DEVELOPER_DIR: "/x" }, all);
		expect(env).toEqual({ JAVA_HOME: "/now", DEVELOPER_DIR: "/x" });
	});

	test("a session's ANDROID_SDK_ROOT is not outranked by a saved ANDROID_HOME", () => {
		expect(withHostEnv({ ANDROID_SDK_ROOT: "/now" }, { ANDROID_HOME: "/then" }, all)).toEqual({
			ANDROID_SDK_ROOT: "/now",
		});
	});

	test("a saved directory that is gone is left out", () => {
		expect(withHostEnv({}, { ANDROID_HOME: "/gone" }, () => false)).toEqual({});
	});

	test("nothing saved leaves the env as it is", () => {
		expect(withHostEnv({ PATH: "a::/b" }, {}, all)).toEqual({ PATH: "a::/b" });
	});
});
