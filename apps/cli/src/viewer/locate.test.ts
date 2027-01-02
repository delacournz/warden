import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunExec, type Exec } from "@delacour/warden-core/exec";
import { ok } from "@delacour/warden-types/result";
import { VIEWER_BINARY, viewerAsset } from "../npm/viewer";
import { makeTgz } from "../update/tar.testing";
import { fetchViewer, locateViewer, tarExtractViewer, viewerHomeDir } from "./locate";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("locateViewer / fetchViewer", () => {
	const TGZ = new TextEncoder().encode("pretend viewer tarball");
	const base = (version: string) => `https://github.com/delacournz/warden/releases/download/v${version}`;
	const target = { platform: "darwin", arch: "arm64", version: "0.4.0" };
	const serve = (files: Record<string, Uint8Array | string>) => async (url: string) => {
		const body = files[url];
		return body === undefined ? new Response("nope", { status: 404 }) : new Response(body);
	};
	const home = () => {
		const dir = mkdtempSync(join(tmpdir(), "warden-viewer-"));
		dirs.push(dir);
		return dir;
	};
	/** writes the layout the real extractor would leave */
	const extract = (target: keyof typeof VIEWER_BINARY) => async (_tgz: Uint8Array, dir: string) => {
		const binary = join(dir, VIEWER_BINARY[target]);
		mkdirSync(join(binary, ".."), { recursive: true });
		writeFileSync(binary, "x");
		return ok(undefined);
	};

	test("WARDEN_VIEWER_PATH wins, even where no build exists", () => {
		const found = locateViewer({
			...target,
			platform: "linux",
			env: { WARDEN_VIEWER_PATH: "/dev/viewer" },
			wardenHome: "/h",
		});
		expect(found).toBe("/dev/viewer");
	});

	test("nothing cached → undefined; after a fetch it is found in $WARDEN_HOME/viewer/<version>", async () => {
		const wardenHome = home();
		const input = { ...target, env: {}, wardenHome };
		expect(locateViewer(input)).toBeUndefined();
		const fetched = await fetchViewer({
			...input,
			fetch: serve({
				[`${base("0.4.0")}/SHA256SUMS`]: `${sha(TGZ)}  ${viewerAsset("darwin-arm64")}\n`,
				[`${base("0.4.0")}/${viewerAsset("darwin-arm64")}`]: TGZ,
			}),
			extract,
		});
		expect(fetched.success && fetched.data.binary).toBe(
			join(viewerHomeDir(wardenHome, "0.4.0"), "Warden.app/Contents/MacOS/warden-viewer")
		);
		expect(locateViewer(input)).toBe(fetched.success ? fetched.data.binary : undefined);
	});

	test("WARDEN_VIEWER_URL replaces the release base", async () => {
		const asked: string[] = [];
		await fetchViewer({
			...target,
			env: { WARDEN_VIEWER_URL: "http://localhost:9/v/" },
			wardenHome: home(),
			fetch: async (url) => {
				asked.push(url);
				return new Response("", { status: 404 });
			},
			extract,
		});
		expect(asked).toEqual(["http://localhost:9/v/SHA256SUMS"]);
	});

	test("WARDEN_VIEWER_URL must be https, on this machine, or a file: URL; nothing is fetched otherwise", async () => {
		for (const url of ["http://mirror.example.com/v", "ftp://mirror.example.com/v", "not a url"]) {
			const asked: string[] = [];
			const fetched = await fetchViewer({
				...target,
				env: { WARDEN_VIEWER_URL: url },
				wardenHome: home(),
				fetch: async (asked_url) => {
					asked.push(asked_url);
					return new Response("", { status: 404 });
				},
				extract,
			});
			expect(fetched).toEqual({
				success: false,
				error: `WARDEN_VIEWER_URL must be an https: URL (http: only for localhost / 127.0.0.1, or file:), got ${JSON.stringify(url)}`,
			});
			expect(asked).toEqual([]);
		}
	});

	test("a checksum mismatch is refused: nothing extracted, nothing left on disk", async () => {
		const wardenHome = home();
		const fetched = await fetchViewer({
			...target,
			env: {},
			wardenHome,
			fetch: serve({
				[`${base("0.4.0")}/SHA256SUMS`]: `${"0".repeat(64)}  ${viewerAsset("darwin-arm64")}\n`,
				[`${base("0.4.0")}/${viewerAsset("darwin-arm64")}`]: TGZ,
			}),
			extract,
		});
		expect(!fetched.success && fetched.error).toContain("checksum mismatch");
		expect(existsSync(viewerHomeDir(wardenHome, "0.4.0"))).toBe(false);
		expect(locateViewer({ ...target, env: {}, wardenHome })).toBeUndefined();
	});

	test("linux x64 fetches its own build; an OS with none says so and asks for nothing", async () => {
		expect(VIEWER_BINARY["win32-x64"]).toBe("warden-viewer.exe");
		const wardenHome = home();
		const input = { ...target, platform: "linux", arch: "x64", env: {}, wardenHome };
		const linux = await fetchViewer({
			...input,
			fetch: serve({
				[`${base("0.4.0")}/SHA256SUMS`]: `${sha(TGZ)}  ${viewerAsset("linux-x64")}\n`,
				[`${base("0.4.0")}/${viewerAsset("linux-x64")}`]: TGZ,
			}),
			extract,
		});
		expect(linux.success && linux.data.binary).toBe(join(viewerHomeDir(wardenHome, "0.4.0"), "warden-viewer"));
		const asked: string[] = [];
		const arm = await fetchViewer({
			...input,
			arch: "arm64",
			fetch: async (url) => {
				asked.push(url);
				return new Response("");
			},
			extract,
		});
		expect(!arm.success && arm.error).toContain("isn't available on linux-arm64 yet");
		expect(asked).toEqual([]);
	});

	test("WSL: the win32-x64 tarball, extracted under viewerRoot", async () => {
		const root = join(home(), "win-local", "warden", "viewer");
		const input = { ...target, platform: "linux", arch: "x64", wsl: true, viewerRoot: root, env: {}, wardenHome: "/h" };
		const fetched = await fetchViewer({
			...input,
			fetch: serve({
				[`${base("0.4.0")}/SHA256SUMS`]: `${sha(TGZ)}  ${viewerAsset("win32-x64")}\n`,
				[`${base("0.4.0")}/${viewerAsset("win32-x64")}`]: TGZ,
			}),
			extract,
		});
		expect(fetched.success && fetched.data.binary).toBe(join(root, "0.4.0", "warden-viewer.exe"));
		expect(locateViewer(input)).toBe(join(root, "0.4.0", "warden-viewer.exe"));
	});
});

describe("tarExtractViewer", () => {
	const APP = "Warden.app";
	const root = () => {
		const dir = mkdtempSync(join(tmpdir(), "warden-viewer-extract-"));
		dirs.push(dir);
		return dir;
	};
	/** An `.app` bundle as the release job packs it: a framework's `Versions/Current` links, executables, plists. */
	const appShaped = (dist: string) => {
		const contents = join(dist, APP, "Contents");
		const framework = join(contents, "Frameworks", "Stub.framework");
		mkdirSync(join(contents, "MacOS"), { recursive: true });
		mkdirSync(join(framework, "Versions", "A", "Resources"), { recursive: true });
		writeFileSync(join(contents, "MacOS", "warden-viewer"), "macho", { mode: 0o755 });
		writeFileSync(join(contents, "MacOS", "helper-tool"), "macho", { mode: 0o700 });
		writeFileSync(join(contents, "Info.plist"), "plist", { mode: 0o644 });
		writeFileSync(join(contents, "_CodeSignature-ish"), "sig", { mode: 0o600 });
		writeFileSync(join(framework, "Versions", "A", "Stub"), "macho", { mode: 0o755 });
		writeFileSync(join(framework, "Versions", "A", "Resources", "Info.plist"), "plist");
		symlinkSync("A", join(framework, "Versions", "Current"));
		symlinkSync("Versions/Current/Stub", join(framework, "Stub"));
		symlinkSync("Versions/Current/Resources", join(framework, "Resources"));
	};
	const pack = async (dist: string): Promise<Uint8Array> => {
		const tgz = join(dist, "..", `${Math.random().toString(36).slice(2)}.tgz`);
		const packed = await bunExec(["tar", "-czf", tgz, "-C", dist, "."]);
		if (packed.exitCode !== 0) throw new Error(packed.stderr);
		return readFileSync(tgz);
	};
	const spy = (ran: string[][], after?: (cmd: readonly string[]) => void): Exec => {
		return async (cmd, opts) => {
			ran.push([...cmd]);
			const result = await bunExec(cmd, opts);
			after?.(cmd);
			return result;
		};
	};
	const mode = (path: string) => statSync(path).mode & 0o7777;

	test("an .app-shaped tarball unpacks with its links and execute bits as packed", async () => {
		const top = root();
		const dist = join(top, "dist");
		appShaped(dist);
		chmodSync(join(dist, APP, "Contents", "MacOS", "warden-viewer"), 0o4777);
		const dest = join(top, "home", "viewer", "0.4.0");
		mkdirSync(dest, { recursive: true });
		writeFileSync(join(dest, "stale"), "old");

		const extracted = await tarExtractViewer(bunExec, "darwin-arm64")(await pack(dist), dest);
		expect(extracted).toEqual({ success: true, data: undefined });
		const contents = join(dest, APP, "Contents");
		const framework = join(contents, "Frameworks", "Stub.framework");
		expect(existsSync(join(dest, "stale"))).toBe(false);
		expect(readdirSync(join(top, "home", "viewer"))).toEqual(["0.4.0"]);
		expect(mode(join(contents, "MacOS", "warden-viewer"))).toBe(0o755);
		expect(mode(join(contents, "MacOS", "helper-tool"))).toBe(0o700);
		expect(mode(join(contents, "Info.plist"))).toBe(0o644);
		expect(mode(join(contents, "_CodeSignature-ish"))).toBe(0o600);
		expect(mode(join(framework, "Versions", "A", "Stub"))).toBe(0o755);
		expect(readlinkSync(join(framework, "Versions", "Current"))).toBe("A");
		expect(readlinkSync(join(framework, "Stub"))).toBe("Versions/Current/Stub");
		expect(readFileSync(join(framework, "Resources", "Info.plist"), "utf8")).toBe("plist");
	});

	test("a link out of the archive, a hard link or a device is refused before tar runs", async () => {
		const top = root();
		const dest = join(top, "viewer", "0.4.0");
		mkdirSync(dest, { recursive: true });
		writeFileSync(join(dest, "keep"), "x");
		const ran: string[][] = [];
		const planted: Uint8Array[] = [];
		for (const plant of [
			(dist: string) => symlinkSync("/etc", join(dist, APP, "Contents", "etc")),
			(dist: string) => symlinkSync("../../../outside", join(dist, APP, "Contents", "out")),
			(dist: string) => linkSync(join(dist, APP, "Contents", "Info.plist"), join(dist, APP, "Contents", "hard")),
		]) {
			const dist = mkdtempSync(join(top, "dist-"));
			appShaped(dist);
			plant(dist);
			planted.push(await pack(dist));
		}
		planted.push(
			makeTgz([
				{ name: `${APP}/Contents/MacOS/warden-viewer`, content: "macho" },
				{ name: `${APP}/Contents/tty`, content: "", type: "3" },
			])
		);
		for (const tgz of planted) {
			const result = await tarExtractViewer(spy(ran), "darwin-arm64")(tgz, dest);
			if (result.success) throw new Error("expected failure");
			expect(result.error).toStartWith("warden-viewer-darwin-arm64.tgz: ");
			expect(result.error).toMatch(/links outside the archive|only files, directories and links inside the archive/);
		}
		expect(ran).toEqual([]);
		expect(existsSync(join(dest, "keep"))).toBe(true);
		expect(readdirSync(join(top, "viewer"))).toEqual(["0.4.0"]);
	});

	test("a tarball that cannot be read to its end is refused before tar runs", async () => {
		const top = root();
		const dest = join(top, "viewer", "0.4.0");
		const ran: string[][] = [];
		const truncated = makeTgz([{ name: "warden-viewer.exe", content: "exe" }], { end: false });
		const result = await tarExtractViewer(spy(ran), "win32-x64")(truncated, dest);
		expect(result).toEqual({
			success: false,
			error: "warden-viewer-win32-x64.tgz: tarball ends without its end-of-archive blocks",
		});
		expect(ran).toEqual([]);
		expect(existsSync(dest)).toBe(false);
	});

	test("the unpacked tree is moved into place only after the walk over it passes", async () => {
		const top = root();
		const dist = join(top, "dist");
		appShaped(dist);
		const dest = join(top, "viewer", "0.4.0");
		mkdirSync(dest, { recursive: true });
		writeFileSync(join(dest, "keep"), "x");
		const ran: string[][] = [];
		const plantAfterTar = (cmd: readonly string[]) => {
			const files = cmd[cmd.length - 1];
			if (files) symlinkSync("/etc", join(files, APP, "Contents", "etc"));
		};
		const result = await tarExtractViewer(spy(ran, plantAfterTar), "darwin-arm64")(await pack(dist), dest);
		expect(result).toEqual({
			success: false,
			error: `warden-viewer-darwin-arm64.tgz: ${APP}/Contents/etc links outside the viewer (/etc)`,
		});
		expect(ran.length).toBe(1);
		expect(readdirSync(dest)).toEqual(["keep"]);
		expect(readdirSync(join(top, "viewer"))).toEqual(["0.4.0"]);
	});

	test("a filesystem error while unpacking is returned, not thrown", async () => {
		const top = root();
		const dest = join(top, "viewer", "0.4.0");
		const failing: Exec = async () => {
			throw new Error("EPERM: operation not permitted, chmod");
		};
		const tgz = makeTgz([{ name: "warden-viewer.exe", content: "exe" }]);
		const result = await tarExtractViewer(failing, "win32-x64")(tgz, dest);
		expect(result).toEqual({
			success: false,
			error: "warden-viewer-win32-x64.tgz: EPERM: operation not permitted, chmod",
		});
		expect(readdirSync(join(top, "viewer"))).toEqual([]);
	});

	test("a tarball without the viewer executable leaves the old copy alone", async () => {
		const top = root();
		const dest = join(top, "viewer", "0.4.0");
		mkdirSync(dest, { recursive: true });
		writeFileSync(join(dest, "keep"), "x");
		const result = await tarExtractViewer(bunExec, "win32-x64")(makeTgz([{ name: "readme", content: "hi" }]), dest);
		expect(!result.success && result.error).toStartWith("warden-viewer-win32-x64.tgz has no warden-viewer.exe; ");
		// the Windows viewer also serves WSL, where the same command would build a Linux binary
		expect(!result.success && result.error).toEndWith(
			"set WARDEN_VIEWER_PATH to a viewer built on Windows, not in a WSL shell (there it builds for Linux): `bun run --cwd apps/desktop tauri:build -- --no-bundle` in a warden checkout, then apps/desktop/src-tauri/target/release/warden-viewer.exe (from WSL: its /mnt/<drive>/… path)"
		);
		expect(readdirSync(dest)).toEqual(["keep"]);
		expect(readdirSync(join(top, "viewer"))).toEqual(["0.4.0"]);
	});
});
