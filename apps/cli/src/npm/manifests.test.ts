import { describe, expect, test } from "bun:test";
import {
	CLI_KEYWORDS,
	E2E_KEYWORDS,
	e2eManifest,
	MCP_SERVER_NAME,
	mainManifest,
	mcpServerJson,
	type PackageMeta,
	platformManifest,
} from "./manifests";
import { RELEASE_TARGETS } from "./platforms";

const meta: PackageMeta = { version: "0.3.0", description: "warden CLI", license: "MIT" };
const withRepo: PackageMeta = { ...meta, repository: "delacournz/warden" };
const withSite: PackageMeta = { ...meta, homepage: "https://warden.co.nz" };

describe("platformManifest", () => {
	test("pins os/cpu, ships the binary + LICENSE, publishes publicly", () => {
		expect(platformManifest("linux-arm64", meta)).toEqual({
			name: "@delacour/warden-linux-arm64",
			version: "0.3.0",
			description: "The linux-arm64 binary for @delacour/warden",
			license: "MIT",
			os: ["linux"],
			cpu: ["arm64"],
			files: ["bin/warden", "LICENSE"],
			preferUnplugged: true,
			publishConfig: { access: "public" },
		});
	});

	test("repo links only when a repository is given", () => {
		expect(platformManifest("linux-arm64", withRepo)).toMatchObject({
			repository: { type: "git", url: "git+https://github.com/delacournz/warden.git" },
			homepage: "https://github.com/delacournz/warden#readme",
			bugs: { url: "https://github.com/delacournz/warden/issues" },
		});
	});
});

describe("platformManifest with the simulator helper", () => {
	const helper = {
		version: "0.1.0",
		idb: "1.1.8",
		xcode: "26.6 (17F113)",
		frameworks: ["A.framework", "B.framework"],
		inject: false,
		emud: false,
		stream: false,
	};

	test("darwin-arm64 ships warden-simd, resources, frameworks and records the build for doctor", () => {
		const manifest = platformManifest("darwin-arm64", meta, helper);
		expect(manifest.files).toEqual([
			"bin/warden",
			"bin/warden-simd",
			"bin/Resources",
			"bin/manifest.json",
			"bin/A.framework",
			"bin/B.framework",
			"LICENSE",
		]);
		expect(manifest.bin).toEqual({ "warden-simd": "bin/warden-simd" });
		expect(manifest.warden).toEqual({ helper: { version: "0.1.0", idb: "1.1.8", xcode: "26.6 (17F113)" } });
	});

	test("without a staged helper, darwin-arm64 is the plain binary package", () => {
		const manifest = platformManifest("darwin-arm64", meta);
		expect(manifest.files).toEqual(["bin/warden", "LICENSE"]);
		expect("bin" in manifest).toBe(false);
		expect("warden" in manifest).toBe(false);
	});

	test("other targets are unchanged even when a helper is passed", () => {
		for (const target of ["darwin-x64", "linux-arm64", "linux-x64"] as const) {
			expect(platformManifest(target, meta, helper)).toEqual(platformManifest(target, meta));
		}
	});
});

describe("mainManifest", () => {
	test("warden bin → JS shim, every platform an exact-version optionalDependency", () => {
		const manifest = mainManifest(meta);
		expect(manifest.name).toBe("@delacour/warden");
		expect(manifest.license).toBe("MIT");
		expect(manifest.bin).toEqual({ warden: "bin/warden.mjs" });
		expect(manifest.files).toEqual([
			"bin/warden.mjs",
			"config/index.mjs",
			"config/index.d.ts",
			"expo-build-cache/index.js",
			"expo-build-cache/index.d.ts",
			"README.md",
			"LICENSE",
		]);
		expect(manifest.exports["./config"]).toEqual({ types: "./config/index.d.ts", default: "./config/index.mjs" });
		expect(manifest.exports["./expo-build-cache"]).toEqual({
			types: "./expo-build-cache/index.d.ts",
			default: "./expo-build-cache/index.js",
		});
		expect(manifest.publishConfig).toEqual({ access: "public" });
		expect(Object.keys(manifest.optionalDependencies)).toEqual(
			RELEASE_TARGETS.map((target) => `@delacour/warden-${target}`)
		);
		expect(new Set(Object.values(manifest.optionalDependencies))).toEqual(new Set(["0.3.0"]));
		expect("dependencies" in manifest).toBe(false);
	});

	test("mcpName ties the package to its MCP Registry entry", () => {
		expect(mainManifest(meta).mcpName).toBe("io.github.delacournz/warden");
	});

	test("homepage = the website when given, even without a repository; wins over the GitHub readme", () => {
		expect(mainManifest(withSite).homepage).toBe("https://warden.co.nz");
		expect("repository" in mainManifest(withSite)).toBe(false);
		expect(platformManifest("linux-arm64", withSite).homepage).toBe("https://warden.co.nz");
		expect(mainManifest({ ...withRepo, homepage: "https://warden.co.nz" })).toMatchObject({
			repository: { type: "git", url: "git+https://github.com/delacournz/warden.git" },
			homepage: "https://warden.co.nz",
			bugs: { url: "https://github.com/delacournz/warden/issues" },
		});
	});

	test("private repo (no repository) → no repository / homepage / bugs", () => {
		const manifest = mainManifest(meta);
		expect("repository" in manifest).toBe(false);
		expect("homepage" in manifest).toBe(false);
		expect("bugs" in manifest).toBe(false);
		expect(mainManifest(withRepo)).toMatchObject({
			repository: { type: "git", url: "git+https://github.com/delacournz/warden.git" },
			homepage: "https://github.com/delacournz/warden#readme",
			bugs: { url: "https://github.com/delacournz/warden/issues" },
		});
	});
});

describe("e2eManifest", () => {
	test("public lock-step package: exact-version peer on warden, only `.` and `./preload` exported", () => {
		expect(e2eManifest(meta, { zod: "^4.4.3" })).toEqual({
			name: "@delacour/warden-e2e",
			version: "0.3.0",
			description:
				"TypeScript e2e testing for React Native and Expo on iOS simulators and Android emulators, run by `warden e2e`: test, expect, screen, device, app",
			license: "MIT",
			type: "module",
			keywords: E2E_KEYWORDS,
			exports: {
				".": { types: "./index.d.ts", default: "./index.mjs" },
				"./preload": { types: "./preload.d.ts", default: "./preload.mjs" },
				"./package.json": "./package.json",
			},
			files: ["*.mjs", "*.d.ts", "types", "LICENSE"],
			peerDependencies: { "@delacour/warden": "0.3.0" },
			dependencies: { zod: "^4.4.3" },
			engines: { bun: ">=1.3" },
			publishConfig: { access: "public" },
		});
	});

	test("no workspace-private dependency leaks into the published manifest; repo links only with a repository", () => {
		const manifest = e2eManifest(withRepo, { zod: "^4.4.3" });
		expect(JSON.stringify(manifest)).not.toContain("workspace:");
		expect(Object.keys(manifest.dependencies)).toEqual(["zod"]);
		expect(manifest.repository).toEqual({ type: "git", url: "git+https://github.com/delacournz/warden.git" });
		expect("repository" in e2eManifest(meta, {})).toBe(false);
	});

	test("homepage = the e2e docs on the website when one is given", () => {
		expect(e2eManifest(withSite, {}).homepage).toBe("https://warden.co.nz/docs/e2e");
		expect("homepage" in e2eManifest(meta, {})).toBe(false);
	});
});

describe("npm keywords", () => {
	test("name the searches warden answers, no duplicates", () => {
		for (const keyword of [
			"ios-simulator",
			"android-emulator",
			"ai-agents",
			"react-native",
			"expo",
			"e2e-testing",
			"mcp",
		]) {
			expect(CLI_KEYWORDS).toContain(keyword);
		}
		for (const keyword of ["e2e-testing", "react-native", "expo", "ios-simulator", "android-emulator"]) {
			expect(E2E_KEYWORDS).toContain(keyword);
		}
		const discovery = [
			"react-native-testing",
			"e2e",
			"end-to-end-testing",
			"expo-testing",
			"mobile-testing",
			"test-automation",
			"detox-alternative",
			"maestro-alternative",
		];
		for (const keyword of discovery) {
			expect(CLI_KEYWORDS).toContain(keyword);
			expect(E2E_KEYWORDS).toContain(keyword);
		}
		expect(new Set(CLI_KEYWORDS).size).toBe(CLI_KEYWORDS.length);
		expect(new Set(E2E_KEYWORDS).size).toBe(E2E_KEYWORDS.length);
	});

	test("the main package carries them", () => {
		expect(mainManifest(meta).keywords).toEqual(CLI_KEYWORDS);
	});
});

describe("mcpServerJson", () => {
	test("the MCP Registry entry: `npx @delacour/warden mcp` over stdio, at the package's version", () => {
		const server = mcpServerJson({ ...withRepo, homepage: "https://warden.co.nz" });
		expect(server).toEqual({
			$schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
			name: MCP_SERVER_NAME,
			title: "warden",
			description: expect.any(String),
			version: "0.3.0",
			websiteUrl: "https://warden.co.nz",
			repository: { url: "https://github.com/delacournz/warden", source: "github" },
			packages: [
				{
					registryType: "npm",
					registryBaseUrl: "https://registry.npmjs.org",
					identifier: "@delacour/warden",
					version: "0.3.0",
					runtimeHint: "npx",
					transport: { type: "stdio" },
					packageArguments: [{ type: "positional", value: "mcp" }],
				},
			],
		});
		expect(server.description.length).toBeLessThanOrEqual(100);
		expect(server.name).toBe(mainManifest(meta).mcpName);
	});
});
