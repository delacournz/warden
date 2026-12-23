import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { type TestContext, testContext } from "../testing";
import { desktopRecordPath, readDesktopRecord, toolEnv, writeDesktopRecord } from "./desktop-record";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});
function env(): Record<string, string | undefined> {
	const ctx = testContext([]);
	ctxs.push(ctx);
	return ctx.env;
}

describe("desktop record", () => {
	test("lives at ~/.warden/desktop.json whatever WARDEN_HOME is, so a Dock launch finds it", () => {
		expect(desktopRecordPath({ HOME: "/u", WARDEN_HOME: "/elsewhere" })).toBe("/u/.warden/desktop.json");
	});

	test("round-trips, keeping an install record across writes that leave it out", () => {
		const e = env();
		writeDesktopRecord(e, {
			cli: ["/bin/warden"],
			wardenHome: "/h",
			version: "1.0.0",
			installed: { app: "/Applications/Warden.app", version: "1.0.0" },
		});
		writeDesktopRecord(e, { cli: ["/bin/warden2"], wardenHome: "/h", version: "1.1.0" });
		expect(readDesktopRecord(e)).toEqual({
			cli: ["/bin/warden2"],
			wardenHome: "/h",
			version: "1.1.0",
			installed: { app: "/Applications/Warden.app", version: "1.0.0" },
		});
	});

	test("missing or malformed reads as none", () => {
		const e = env();
		expect(readDesktopRecord(e)).toBeUndefined();
		writeDesktopRecord(e, { cli: ["/w"], wardenHome: "/h", version: "1" });
		writeFileSync(desktopRecordPath(e), '{"cli":"not-an-array"}');
		expect(readDesktopRecord(e)).toBeUndefined();
	});

	test("toolEnv keeps only what the CLI needs to find its tools, never a session or secret", () => {
		expect(
			toolEnv({
				PATH: "/opt/homebrew/bin:/usr/bin",
				ANDROID_HOME: "/sdk",
				WARDEN_SESSION_ID: "s",
				GITHUB_TOKEN: "t",
				JAVA_HOME: "",
			})
		).toEqual({ PATH: "/opt/homebrew/bin:/usr/bin", ANDROID_HOME: "/sdk" });
	});

	test("env round-trips; a non-string value drops the whole env", () => {
		const e = env();
		writeDesktopRecord(e, { cli: ["/w"], wardenHome: "/h", version: "1", env: { PATH: "/p" } });
		expect(readDesktopRecord(e)?.env).toEqual({ PATH: "/p" });
		writeFileSync(desktopRecordPath(e), '{"cli":["/w"],"wardenHome":"/h","version":"1","env":{"PATH":1}}');
		expect(readDesktopRecord(e)?.env).toBeUndefined();
	});
});
