import { existsSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";
import type { Exec } from "../exec";
import type { Platform } from "../types";
import { plistValue } from "./import-base";
import { apkPackageName } from "./repack-android";

/**
 * A prebuilt app handed to warden (`app install`): an iOS `.app` directory or an Android `.apk`. `bundleId` and the iOS
 * `sdk` (`DTPlatformName`) are absent when this machine cannot read them: no `plutil` off macOS, no `aapt2` without an
 * Android SDK.
 */
export type AppArtifact = { path: string; bundleId?: string } & (
	| { platform: "ios"; sdk?: string }
	| { platform: "android" }
);

/** The platform `path` installs on, from what it is on disk; anything else is refused with what to pass instead. */
export function artifactPlatform(path: string): Result<Platform> {
	const st = statSync(path, { throwIfNoEntry: false });
	if (st === undefined) return err(`${path}: no such file or directory`);
	const name = basename(path);
	switch (extname(name).toLowerCase()) {
		case ".app":
			return st.isDirectory() && existsSync(join(path, "Info.plist"))
				? ok("ios")
				: err(`${name}: not an .app bundle (a directory with an Info.plist)`);
		case ".apk":
			return st.isFile() ? ok("android") : err(`${name}: not an .apk file`);
		case ".ipa":
			return err(`${name}: an .ipa is a physical-device archive: pass the .app directory or an Android .apk`);
		case ".aab":
			return err(`${name}: an .aab is a store bundle that no device installs: pass an .apk`);
		default:
			return err(`${name}: expected an iOS .app directory or an Android .apk`);
	}
}

/** What `path` is and the app it holds. Reads the artifact only; touches no device. */
export async function readArtifact(
	exec: Exec,
	path: string,
	env: Record<string, string | undefined>
): AsyncResult<AppArtifact> {
	const platform = artifactPlatform(path);
	if (!platform.success) return platform;
	if (platform.data === "android") {
		const bundleId = await apkPackageName(exec, path, env);
		return ok({ platform: "android", path, ...(bundleId !== undefined ? { bundleId } : {}) });
	}
	const [bundleId, sdk] = await Promise.all([
		plistValue(exec, path, "CFBundleIdentifier"),
		plistValue(exec, path, "DTPlatformName"),
	]);
	return ok({
		platform: "ios",
		path,
		...(bundleId !== undefined ? { bundleId } : {}),
		...(sdk !== undefined ? { sdk } : {}),
	});
}

/** Why an iOS build cannot go on this kind of device; undefined when it can, or its SDK is unknown. */
export function deviceBuildError(artifact: AppArtifact, physical: boolean): string | undefined {
	if (artifact.platform !== "ios" || artifact.sdk === undefined) return undefined;
	const wanted = physical ? "iphoneos" : "iphonesimulator";
	if (artifact.sdk === wanted) return undefined;
	const target = physical ? "a physical iPhone" : "the iOS simulator";
	return `${basename(artifact.path)} is built for ${artifact.sdk}, not ${target}: build it with -sdk ${wanted}`;
}
