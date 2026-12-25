import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exec, ExecResult } from "../exec";
import { artifactPlatform, deviceBuildError, readArtifact } from "./artifact";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh directory per use, removed after the test. */
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "warden-artifact-"));
	dirs.push(dir);
	return dir;
}

function app(dir: string, name = "Demo.app"): string {
	const path = join(dir, name);
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "Info.plist"), "plist");
	return path;
}

function file(dir: string, name: string): string {
	const path = join(dir, name);
	writeFileSync(path, "x");
	return path;
}

/** A fake SDK with the three build-tools warden looks for. */
function sdk(dir: string): string {
	const tools = join(dir, "sdk", "build-tools", "35.0.0");
	mkdirSync(tools, { recursive: true });
	for (const t of ["zipalign", "apksigner", "aapt2"]) writeFileSync(join(tools, t), "");
	return join(dir, "sdk");
}

const plutil =
	(values: Record<string, string>): Exec =>
	async (cmd): Promise<ExecResult> => {
		const value = cmd[0] === "plutil" ? values[cmd[2] ?? ""] : undefined;
		return value === undefined
			? { exitCode: 1, stdout: "", stderr: "no" }
			: { exitCode: 0, stdout: `${value}\n`, stderr: "" };
	};

describe("artifactPlatform", () => {
	test("a .app directory with an Info.plist is iOS, an .apk file is Android, whatever the case of the extension", () => {
		const dir = scratch();
		expect(artifactPlatform(app(dir))).toEqual({ success: true, data: "ios" });
		expect(artifactPlatform(`${app(dir)}/`)).toEqual({ success: true, data: "ios" });
		expect(artifactPlatform(file(dir, "a.APK"))).toEqual({ success: true, data: "android" });
	});

	test("anything else is refused with what to pass instead", () => {
		const dir = scratch();
		const reason = (path: string): string => {
			const r = artifactPlatform(path);
			return r.success ? "ok" : r.error;
		};
		expect(reason(join(dir, "gone.apk"))).toContain("no such file or directory");
		expect(reason(file(dir, "Demo.ipa"))).toContain("an .ipa is a physical-device archive");
		expect(reason(file(dir, "app.aab"))).toContain("an .aab is a store bundle");
		expect(reason(file(dir, "notes.txt"))).toContain("expected an iOS .app directory or an Android .apk");
		expect(reason(file(dir, "Flat.app"))).toContain("not an .app bundle");
		mkdirSync(join(dir, "Empty.app"));
		expect(reason(join(dir, "Empty.app"))).toContain("not an .app bundle");
		mkdirSync(join(dir, "dir.apk"));
		expect(reason(join(dir, "dir.apk"))).toContain("not an .apk file");
	});
});

describe("readArtifact", () => {
	test("iOS: the bundle id and the SDK it was built with, from Info.plist", async () => {
		const exec = plutil({ CFBundleIdentifier: "com.demo", DTPlatformName: "iphonesimulator" });
		const path = app(scratch());
		expect(await readArtifact(exec, path, {})).toEqual({
			success: true,
			data: { platform: "ios", path, bundleId: "com.demo", sdk: "iphonesimulator" },
		});
	});

	test("iOS without plutil (off macOS): neither is known", async () => {
		const path = app(scratch());
		expect(await readArtifact(plutil({}), path, {})).toEqual({ success: true, data: { platform: "ios", path } });
	});

	test("Android: the package from the SDK's aapt2", async () => {
		const dir = scratch();
		const root = sdk(dir);
		const calls: string[][] = [];
		const exec: Exec = async (cmd) => {
			calls.push([...cmd]);
			return { exitCode: 0, stdout: "package: name='com.demo.droid' versionCode='1'\n", stderr: "" };
		};
		const path = file(dir, "app.apk");
		expect(await readArtifact(exec, path, { ANDROID_HOME: root, HOME: dir })).toEqual({
			success: true,
			data: { platform: "android", path, bundleId: "com.demo.droid" },
		});
		expect(calls).toEqual([[join(root, "build-tools", "35.0.0", "aapt2"), "dump", "badging", path]]);
	});

	test("Android without an SDK, or an aapt2 that fails: no package, still an artifact", async () => {
		const dir = scratch();
		const path = file(dir, "app.apk");
		const bare = { success: true as const, data: { platform: "android" as const, path } };
		expect(await readArtifact(plutil({}), path, { HOME: dir })).toEqual(bare);
		expect(await readArtifact(plutil({}), path, { ANDROID_HOME: sdk(dir), HOME: dir })).toEqual(bare);
	});
});

describe("deviceBuildError", () => {
	const ios = (sdkName?: string) => ({
		platform: "ios" as const,
		path: "/x/Demo.app",
		...(sdkName === undefined ? {} : { sdk: sdkName }),
	});

	test("a simulator takes only a simulator build, a phone only a device build", () => {
		expect(deviceBuildError(ios("iphonesimulator"), false)).toBeUndefined();
		expect(deviceBuildError(ios("iphoneos"), false)).toBe(
			"Demo.app is built for iphoneos, not the iOS simulator: build it with -sdk iphonesimulator"
		);
		expect(deviceBuildError(ios("iphoneos"), true)).toBeUndefined();
		expect(deviceBuildError(ios("iphonesimulator"), true)).toBe(
			"Demo.app is built for iphonesimulator, not a physical iPhone: build it with -sdk iphoneos"
		);
	});

	test("an unknown SDK, and any APK, pass", () => {
		expect(deviceBuildError(ios(), false)).toBeUndefined();
		expect(deviceBuildError({ platform: "android", path: "/x/a.apk" }, false)).toBeUndefined();
	});
});
