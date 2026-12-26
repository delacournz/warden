import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { viewerBuild } from "./viewer";

const repoRoot = join(import.meta.dir, "..", "..", "..", "..");
const read = (path: string) => readFileSync(path, "utf8");

describe("viewerBuild (link --viewer)", () => {
	const build = viewerBuild(repoRoot, "debug");

	test("runs a script that exists, in the desktop app", () => {
		expect(build.cwd).toBe(join(repoRoot, "apps", "desktop"));
		const manifest: { scripts: Record<string, string> } = JSON.parse(read(join(build.cwd, "package.json")));
		expect(build.cmd.slice(0, 3)).toEqual(["bun", "run", "tauri:build"]);
		expect(Object.keys(manifest.scripts)).toContain("tauri:build");
	});

	test("names the executable tauri writes: the product's .app, the crate's binary", () => {
		const tauri: { productName: string } = JSON.parse(read(join(build.cwd, "src-tauri", "tauri.conf.json")));
		const crate = /^name = "([^"]+)"/m.exec(read(join(build.cwd, "src-tauri", "Cargo.toml")))?.[1] ?? "";
		expect(existsSync(join(build.cwd, "src-tauri", "Cargo.toml"))).toBe(true);
		expect(build.binary).toBe(
			join(build.cwd, "src-tauri/target/debug/bundle/macos", `${tauri.productName}.app/Contents/MacOS/${crate}`)
		);
	});

	test("debug passes --debug; release does not and lands under target/release", () => {
		expect(build.cmd.slice(3)).toEqual(["--", "--debug", "--bundles", "app"]);
		const release = viewerBuild(repoRoot, "release");
		expect(release.cmd.slice(3)).toEqual(["--", "--bundles", "app"]);
		expect(release.binary).toContain(join("src-tauri", "target", "release"));
	});
});
