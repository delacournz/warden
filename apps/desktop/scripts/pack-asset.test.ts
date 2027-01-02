import { describe, expect, test } from "bun:test";
import { assetName, bundleCandidates, rustTriple, stagedEntry, VIEWER_TARGETS } from "./pack-asset";

describe("rustTriple", () => {
	test("maps every target", () => {
		expect(rustTriple("darwin-arm64")).toBe("aarch64-apple-darwin");
		expect(rustTriple("darwin-x64")).toBe("x86_64-apple-darwin");
		expect(rustTriple("win32-x64")).toBe("x86_64-pc-windows-msvc");
		expect(rustTriple("linux-x64")).toBe("x86_64-unknown-linux-gnu");
	});
});

describe("assetName", () => {
	test("is a .tgz for every target, windows included", () => {
		for (const target of VIEWER_TARGETS) expect(assetName(target)).toBe(`warden-viewer-${target}.tgz`);
	});
});

describe("stagedEntry", () => {
	test("is the archive-root entry the CLI resolves", () => {
		expect(stagedEntry("darwin-arm64")).toBe("Warden.app");
		expect(stagedEntry("darwin-x64")).toBe("Warden.app");
		expect(stagedEntry("win32-x64")).toBe("warden-viewer.exe");
		expect(stagedEntry("linux-x64")).toBe("warden-viewer");
	});
});

describe("bundleCandidates", () => {
	test("prefers the triple-scoped output of a cross build, then the host build", () => {
		expect(bundleCandidates("darwin-x64", "release")).toEqual([
			"src-tauri/target/x86_64-apple-darwin/release/bundle/macos/Warden.app",
			"src-tauri/target/release/bundle/macos/Warden.app",
		]);
	});

	test("windows points at the bare exe", () => {
		expect(bundleCandidates("win32-x64", "release")).toEqual([
			"src-tauri/target/x86_64-pc-windows-msvc/release/warden-viewer.exe",
			"src-tauri/target/release/warden-viewer.exe",
		]);
	});

	test("linux points at the bare executable", () => {
		expect(bundleCandidates("linux-x64", "release")[0]).toBe(
			"src-tauri/target/x86_64-unknown-linux-gnu/release/warden-viewer"
		);
	});

	test("honours the profile", () => {
		expect(bundleCandidates("darwin-arm64", "debug")[1]).toBe("src-tauri/target/debug/bundle/macos/Warden.app");
	});
});
