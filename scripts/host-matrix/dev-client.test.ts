import { describe, expect, test } from "bun:test";
import config from "../../apps/example/warden.config";

const command: string | undefined = config.projects[0]?.kinds.dev?.build.ios;

describe("the example app's dev client build", () => {
	test("is a generic-simulator Debug xcodebuild, so it never boots a simulator", () => {
		expect(command).toContain('-destination "generic/platform=iOS Simulator"');
		expect(command).toContain("-configuration Debug");
		expect(command).not.toContain("expo run");
	});

	test("compiles this Mac's architecture alone, into the directory warden reads", () => {
		expect(command).toContain('ARCHS="$(uname -m)"');
		expect(command).toContain("COMPILER_INDEX_STORE_ENABLE=NO");
		expect(command).toContain("-derivedDataPath build ");
	});

	test("generates ios/ and installs pods on a fresh checkout", () => {
		expect(command).toContain("expo prebuild --platform ios");
		expect(command).toContain("pod install --project-directory=ios");
	});
});
