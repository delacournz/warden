import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamTarget } from "./helper";
import { fakeHelperDist } from "./helper.testing";
import { stageHelper, stageStreamHelper } from "./helper-stage";

let root: string;
let dist: string;
let bin: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "warden-helper-stage-"));
	dist = join(root, "dist");
	bin = join(root, "pkg", "bin");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("stageHelper", () => {
	test("copies binary, resources, manifest and every framework into bin/", () => {
		fakeHelperDist(dist);
		const staged = stageHelper({ distDir: dist, binDir: bin, required: false });
		expect(staged).toEqual({
			success: true,
			data: {
				version: "0.1.0",
				idb: "1.1.8",
				xcode: "26.6 (17F113)",
				frameworks: ["AccessibilityPlatformTranslationStub.framework", "CoreSimulatorStub.framework"],
				inject: false,
				emud: false,
				stream: false,
			},
		});
		for (const path of [
			"warden-simd",
			"Resources/SimulatorFrameworkBridge-iOS",
			"manifest.json",
			"CoreSimulatorStub.framework/Info.plist",
			"AccessibilityPlatformTranslationStub.framework/Info.plist",
		]) {
			expect(existsSync(join(bin, path))).toBe(true);
		}
		expect(statSync(join(bin, "warden-simd")).mode & 0o111).toBe(0o111);
	});

	test("the injected dylib is staged when built, and a release build requires it", () => {
		fakeHelperDist(dist, { inject: true, emud: true, stream: true });
		const staged = stageHelper({ distDir: dist, binDir: bin, required: true });
		expect(staged.success && staged.data?.inject).toBe(true);
		expect(existsSync(join(bin, "libwarden-inject.dylib"))).toBe(true);

		const bare = join(root, "bare");
		fakeHelperDist(bare);
		const missing = stageHelper({ distDir: bare, binDir: join(root, "pkg2", "bin"), required: true });
		expect(missing.success).toBe(false);
		if (!missing.success) expect(missing.error).toContain("libwarden-inject.dylib");
		expect(stageHelper({ distDir: bare, binDir: join(root, "pkg3", "bin"), required: false }).success).toBe(true);
	});

	test("warden-emud (the Android emulator stream encoder) is staged executable when built, and a release build requires it", () => {
		fakeHelperDist(dist, { inject: true, emud: true, stream: true });
		const staged = stageHelper({ distDir: dist, binDir: bin, required: true });
		expect(staged.success && staged.data?.emud).toBe(true);
		expect(statSync(join(bin, "warden-emud")).mode & 0o111).toBe(0o111);

		const bare = join(root, "bare-emud");
		fakeHelperDist(bare, { inject: true, stream: true });
		const missing = stageHelper({ distDir: bare, binDir: join(root, "pkg4", "bin"), required: true });
		expect(missing.success).toBe(false);
		if (!missing.success) expect(missing.error).toContain("warden-emud");
	});

	test("warden-stream (the live stream publisher) is staged executable when built, and a release build requires it", () => {
		fakeHelperDist(dist, { inject: true, emud: true, stream: true });
		const staged = stageHelper({ distDir: dist, binDir: bin, required: true });
		expect(staged.success && staged.data?.stream).toBe(true);
		expect(statSync(join(bin, "warden-stream")).mode & 0o111).toBe(0o111);

		const bare = join(root, "bare-stream");
		fakeHelperDist(bare, { inject: true, emud: true });
		const missing = stageHelper({ distDir: bare, binDir: join(root, "pkg5", "bin"), required: true });
		expect(missing.success).toBe(false);
		if (!missing.success) {
			expect(missing.error).toContain("warden-stream");
			expect(missing.error).toContain("native:stream");
		}
		const optional = stageHelper({ distDir: bare, binDir: join(root, "pkg6", "bin"), required: false });
		expect(optional.success && optional.data?.stream).toBe(false);
	});

	test("no helper built: skipped, unless required", () => {
		expect(stageHelper({ distDir: dist, binDir: bin, required: false })).toEqual({ success: true, data: undefined });
		const required = stageHelper({ distDir: dist, binDir: bin, required: true });
		expect(required.success).toBe(false);
		if (!required.success) expect(required.error).toContain("--require-helper");
		expect(existsSync(bin)).toBe(false);
	});

	test.each([
		["guest", { guest: false }, "SimulatorFrameworkBridge-iOS"],
		["manifest", { manifest: false }, "manifest.json"],
		["frameworks", { frameworks: [] }, "*.framework"],
	])("incomplete dist (missing %s) is an error even when not required", (_name, opts, message) => {
		fakeHelperDist(dist, opts);
		const staged = stageHelper({ distDir: dist, binDir: bin, required: false });
		expect(staged.success).toBe(false);
		if (!staged.success) expect(staged.error).toContain(message);
		expect(existsSync(bin)).toBe(false);
	});
});

describe("stageStreamHelper: the publisher per os / arch", () => {
	const put = (path: string, body: string) => {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, body, { mode: 0o644 });
	};
	const staged = (platform: string, arch: string) => stageStreamHelper({ distDir: dist, binDir: bin, platform, arch });

	test.each<[string, string, StreamTarget, string]>([
		["darwin", "arm64", "darwin-arm64", "mac"],
		["linux", "x64", "linux-x64", "linux"],
	])("%s-%s gets its own build", (platform, arch, target, body) => {
		put(join(dist, "warden-stream"), "mac");
		put(join(dist, "linux-x64", "warden-stream"), "linux");
		expect(staged(platform, arch)).toEqual({ kind: "staged", target, path: join(bin, "warden-stream") });
		expect(readFileSync(join(bin, "warden-stream"), "utf8")).toBe(body);
		expect(statSync(join(bin, "warden-stream")).mode & 0o111).toBe(0o111);
	});

	test("no Linux build: it says so, and the Mac binary is never staged in its place", () => {
		put(join(dist, "warden-stream"), "mac");
		const result = staged("linux", "x64");
		expect(result.kind).toBe("not-available");
		expect(result.kind === "not-available" && result.message).toContain("linux-x64");
		expect(existsSync(join(bin, "warden-stream"))).toBe(false);
	});

	test.each([
		["linux", "arm64"],
		["darwin", "x64"],
		["win32", "x64"],
	])("%s-%s has no publisher", (platform, arch) => {
		put(join(dist, "warden-stream"), "mac");
		const result = staged(platform, arch);
		expect(result).toEqual({ kind: "not-available", message: `no warden-stream for ${platform}-${arch}` });
		expect(existsSync(bin)).toBe(false);
	});
});
