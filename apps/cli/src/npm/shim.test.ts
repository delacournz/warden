import { describe, expect, test } from "bun:test";
import { locateBinary, type ShimDeps, versionSkewWarning } from "./shim";

function deps(overrides: Partial<ShimDeps> = {}): ShimDeps {
	return {
		platform: "darwin",
		arch: "arm64",
		env: {},
		scriptDir: "/g/node_modules/@delacour/warden/bin",
		resolvePackageJson: (name) => `/g/node_modules/${name}/package.json`,
		...overrides,
	};
}

describe("locateBinary", () => {
	test("resolves the platform package's bin/warden", () => {
		expect(locateBinary(deps())).toEqual({
			success: true,
			data: "/g/node_modules/@delacour/warden-darwin-arm64/bin/warden",
		});
	});

	test("WARDEN_BINARY overrides resolution", () => {
		expect(locateBinary(deps({ env: { WARDEN_BINARY: "/custom/warden" } }))).toEqual({
			success: true,
			data: "/custom/warden",
		});
	});

	test("unsupported platform → clear error with the build-from-source hint", () => {
		const result = locateBinary(deps({ platform: "win32", arch: "x64" }));
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error).toContain("win32-x64");
			expect(result.error).toContain("build from source");
		}
	});

	test("platform package missing (optional deps skipped) → names the package and the fix", () => {
		const result = locateBinary(
			deps({
				resolvePackageJson: () => {
					throw new Error("Cannot find module");
				},
			})
		);
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error).toContain("@delacour/warden-darwin-arm64");
			expect(result.error).toContain("optional");
		}
	});

	test("a shim copied out of its package (a cache that flattens symlinks) finds the npm global prefix's install", () => {
		const tried: (readonly string[] | undefined)[] = [];
		const result = locateBinary(
			deps({
				scriptDir: "/cache/warden-cli/bin",
				resolvePackageJson: (name, paths) => {
					tried.push(paths);
					if (!paths) throw new Error("Cannot find module");
					return `${paths[0]}/node_modules/${name}/package.json`;
				},
			})
		);
		expect(tried).toEqual([undefined, ["/cache/warden-cli/lib/node_modules/@delacour/warden"]]);
		expect(result).toEqual({
			success: true,
			data: "/cache/warden-cli/lib/node_modules/@delacour/warden/node_modules/@delacour/warden-darwin-arm64/bin/warden",
		});
	});
});

describe("versionSkewWarning", () => {
	test("a new shim over an old platform binary says which runs and how to fix it", () => {
		expect(versionSkewWarning("0.22.0", "@delacour/warden-linux-x64", "0.21.0")).toBe(
			"@delacour/warden: this is @delacour/warden@0.22.0 but @delacour/warden-linux-x64 is 0.21.0, so warden 0.21.0 runs; reinstall to match: npm i -g @delacour/warden@0.22.0 (or bun add -g @delacour/warden@0.22.0)"
		);
	});

	test("matching or unknown versions say nothing", () => {
		expect(versionSkewWarning("0.22.0", "@delacour/warden-linux-x64", "0.22.0")).toBeUndefined();
		expect(versionSkewWarning(undefined, "@delacour/warden-linux-x64", "0.21.0")).toBeUndefined();
		expect(versionSkewWarning("0.22.0", "@delacour/warden-linux-x64", undefined)).toBeUndefined();
	});
});
