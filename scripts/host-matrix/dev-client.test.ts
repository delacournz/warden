import { describe, expect, test } from "bun:test";
import { devClientArgv } from "./dev-client";

const argv = devClientArgv("0123abc");
const command = argv[2] ?? "";

describe("the CI dev client build", () => {
	test("is a generic-simulator Debug xcodebuild, so it never boots a simulator", () => {
		expect(command).toContain('-destination "generic/platform=iOS Simulator"');
		expect(command).toContain("-configuration Debug");
		expect(command).not.toContain("expo run");
	});

	test("compiles this Mac's architecture alone", () => {
		expect(command).toContain('ARCHS="$(uname -m)"');
		expect(command).toContain("COMPILER_INDEX_STORE_ENABLE=NO");
	});

	test("starts from an ios/ generated for the dev kind, not the simulator build's", () => {
		expect(command).toStartWith("bunx expo prebuild --platform ios --clean --no-install && pod install");
	});

	test("files the built app under the fingerprint it was given, where `app ensure --kind dev` looks", () => {
		expect(command).toContain("-derivedDataPath build ");
		expect(command).toEndWith(
			'&& warden builds import build/Build/Products/Debug-iphonesimulator/*.app --kind dev --hash "$1"'
		);
		expect(argv.slice(3)).toEqual(["dev-client", "0123abc"]);
	});
});
