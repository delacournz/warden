import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "@delacour/warden-types/result";
import { VIEWER_BINARY, viewerAsset } from "../npm/viewer";
import { fetchViewer, locateViewer, viewerHomeDir } from "./locate";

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
			join(viewerHomeDir(wardenHome, "0.4.0"), "warden viewer.app/Contents/MacOS/warden-viewer")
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

	test("windows asks for the .exe layout; linux is an honest not-yet", async () => {
		expect(VIEWER_BINARY["win32-x64"]).toBe("warden-viewer.exe");
		const asked: string[] = [];
		const linux = await fetchViewer({
			...target,
			platform: "linux",
			arch: "x64",
			env: {},
			wardenHome: home(),
			fetch: async (url) => {
				asked.push(url);
				return new Response("");
			},
			extract,
		});
		expect(!linux.success && linux.error).toBe(
			"warden view isn't available on linux yet (viewer builds: darwin-arm64, darwin-x64, win32-x64; under WSL2 on x64 warden uses the Windows viewer)"
		);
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
