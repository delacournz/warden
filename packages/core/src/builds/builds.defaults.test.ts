import { describe, expect, test } from "bun:test";
import { ANDROID_ABI_CHECK, ANDROID_ABI_SHELL } from "./android-abi";
import {
	ANDROID_NATIVE_PREPARE,
	androidGradleCommand,
	defaultBuildCommand,
	IOS_NATIVE_PREPARE,
} from "./builds.defaults";

describe("defaultBuildCommand", () => {
	test("ios: generates the native project and installs pods only when they are missing or stale, then builds", () => {
		expect(IOS_NATIVE_PREPARE).toBe(
			"{ [ -f ios/Podfile ] || bunx expo prebuild --platform ios --no-install; } && " +
				"{ diff -q ios/Podfile.lock ios/Pods/Manifest.lock >/dev/null 2>&1 || pod install --project-directory=ios; }"
		);
		expect(defaultBuildCommand("ios", "Debug")).toBe(
			`${IOS_NATIVE_PREPARE} && bunx expo run:ios --no-install --no-bundler`
		);
		expect(defaultBuildCommand("ios", "Release")).toBe(
			`${IOS_NATIVE_PREPARE} && bunx expo run:ios --configuration Release --no-install --no-bundler`
		);
	});

	test("android: prebuilds when android/ is missing, then runs gradle alone (expo run:android would install on whatever device is booted)", () => {
		const abi = `-PreactNativeArchitectures=${ANDROID_ABI_SHELL}`;
		expect(defaultBuildCommand("android", "Debug")).toBe(
			`${ANDROID_ABI_CHECK} && ${ANDROID_NATIVE_PREPARE} && cd android && ./gradlew app:assembleDebug ${abi}`
		);
		expect(defaultBuildCommand("android", "Release")).toBe(
			`${ANDROID_ABI_CHECK} && ${ANDROID_NATIVE_PREPARE} && cd android && ./gradlew app:assembleRelease ${abi}`
		);
		expect(defaultBuildCommand("android", "Release")).not.toContain("expo run:android");
	});

	test("android: one ABI per build, WARDEN_ANDROID_ABI first (checked before Gradle runs), else the machine's own", () => {
		for (const framework of ["expo", "react-native"] as const) {
			const command = androidGradleCommand("Release", framework);
			expect(command.startsWith(`${ANDROID_ABI_CHECK} && `)).toBe(true);
			expect(command).toContain(`-PreactNativeArchitectures=${ANDROID_ABI_SHELL}`);
		}
		expect(ANDROID_ABI_SHELL).toContain("${WARDEN_ANDROID_ABI:-");
		expect(ANDROID_ABI_SHELL).toContain("aarch64");
	});
});
