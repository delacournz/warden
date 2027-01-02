import { describe, expect, test } from "bun:test";
import { isWsl, viewerTarget } from "./viewer";

describe("isWsl", () => {
	test("a WSL shell's env, or a microsoft kernel when the env was scrubbed", () => {
		expect(isWsl("linux", { WSL_DISTRO_NAME: "Ubuntu" })).toBe(true);
		expect(isWsl("linux", { WSL_INTEROP: "/run/WSL/1_interop" })).toBe(true);
		expect(isWsl("linux", {}, "5.15.167.4-microsoft-standard-WSL2\n")).toBe(true);
		expect(isWsl("linux", {}, "4.4.0-19041-Microsoft")).toBe(true);
	});

	test("plain linux, and any other OS, is not WSL", () => {
		expect(isWsl("linux", {}, "6.8.0-45-generic")).toBe(false);
		expect(isWsl("linux", {})).toBe(false);
		expect(isWsl("darwin", { WSL_DISTRO_NAME: "Ubuntu" })).toBe(false);
		expect(isWsl("win32", {}, "microsoft")).toBe(false);
	});
});

describe("viewerTarget", () => {
	test("each viewer build is its own target", () => {
		expect(viewerTarget("darwin", "arm64")).toEqual({ success: true, data: "darwin-arm64" });
		expect(viewerTarget("darwin", "x64")).toEqual({ success: true, data: "darwin-x64" });
		expect(viewerTarget("win32", "x64")).toEqual({ success: true, data: "win32-x64" });
		expect(viewerTarget("linux", "x64")).toEqual({ success: true, data: "linux-x64" });
	});

	test("WSL on x64 runs the Windows viewer", () => {
		expect(viewerTarget("linux", "x64", true)).toEqual({ success: true, data: "win32-x64" });
	});

	test("no build is an error that names the builds", () => {
		const builds = "(builds: darwin-arm64, darwin-x64, win32-x64, linux-x64)";
		for (const wsl of [false, true]) {
			const arm = viewerTarget("linux", "arm64", wsl);
			expect(!arm.success && arm.error).toBe(`the Warden desktop app isn't available on linux-arm64 yet ${builds}`);
		}
		const other = viewerTarget("freebsd", "x64");
		expect(!other.success && other.error).toBe(`the Warden desktop app isn't available on freebsd-x64 yet ${builds}`);
	});
});
