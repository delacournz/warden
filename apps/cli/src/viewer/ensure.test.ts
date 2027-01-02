import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bunExec } from "@delacour/warden-core/exec";
import { fakeExec, type TestContext, testContext } from "../testing";
import { makeTgz } from "../update/tar.testing";
import { readDesktopRecord, writeDesktopRecord } from "./desktop-record";
import { ensureViewer } from "./ensure";

let ctx: TestContext | undefined;
afterEach(() => {
	ctx?.cleanup();
	ctx = undefined;
});

describe("ensureViewer", () => {
	test("darwin: the ~/Applications copy from this version wins, so warden view and the dashboard share one app", async () => {
		ctx = testContext([]);
		ctx.os = "darwin";
		const app = join(ctx.env.HOME ?? "", "Applications", "Warden.app");
		mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
		writeFileSync(join(app, "Contents", "MacOS", "warden-viewer"), "");
		writeDesktopRecord(ctx.env, {
			cli: ["/w"],
			wardenHome: "/h",
			version: "0.0.1",
			installed: { app, version: "0.0.1" },
		});
		const r = await ensureViewer(ctx, { version: "0.0.1", fetch: () => Promise.reject(new Error("no network")) });
		expect(r).toEqual({ success: true, data: { path: join(app, "Contents", "MacOS", "warden-viewer"), fresh: false } });
	});

	test("an installed copy from another version is passed over", async () => {
		ctx = testContext([]);
		ctx.os = "darwin";
		const app = join(ctx.env.HOME ?? "", "Applications", "Warden.app");
		mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
		writeFileSync(join(app, "Contents", "MacOS", "warden-viewer"), "");
		writeDesktopRecord(ctx.env, {
			cli: ["/w"],
			wardenHome: "/h",
			version: "0.0.0",
			installed: { app, version: "0.0.0" },
		});
		const r = await ensureViewer(ctx, { version: "0.0.1", fetch: async () => new Response("", { status: 404 }) });
		expect(r.success).toBe(false);
	});

	test("a record whose CLI still exists is left alone: only warden desktop overwrites it", async () => {
		ctx = testContext([]);
		ctx.env.WARDEN_VIEWER_PATH = "/dev/viewer";
		const kept = join(ctx.env.HOME ?? "", "warden-bin");
		writeFileSync(kept, "");
		writeDesktopRecord(ctx.env, { cli: [kept], wardenHome: "/h", version: "0.0.0" });
		await ensureViewer(ctx, { version: "0.0.1", self: () => ["/bin/other"] });
		expect(readDesktopRecord(ctx.env)?.cli).toEqual([kept]);
	});

	test("a record whose CLI is gone (deleted worktree) is replaced", async () => {
		ctx = testContext([]);
		ctx.env.WARDEN_VIEWER_PATH = "/dev/viewer";
		writeDesktopRecord(ctx.env, { cli: ["/bun", "/gone/cli.ts"], wardenHome: "/h", version: "0.0.0" });
		await ensureViewer(ctx, { version: "0.0.1", self: () => ["/bin/warden"] });
		expect(readDesktopRecord(ctx.env)?.cli).toEqual(["/bin/warden"]);
	});

	test("a found app records how the dashboard reaches this CLI", async () => {
		ctx = testContext([]);
		ctx.env.WARDEN_VIEWER_PATH = "/dev/viewer";
		await ensureViewer(ctx, { version: "0.0.1", self: () => ["/bin/warden"] });
		expect(readDesktopRecord(ctx.env)).toMatchObject({
			cli: ["/bin/warden"],
			wardenHome: ctx.env.WARDEN_HOME ?? "",
			version: "0.0.1",
		});
	});

	test("WARDEN_VIEWER_PATH wins and nothing is downloaded", async () => {
		ctx = testContext([]);
		ctx.env.WARDEN_VIEWER_PATH = "/dev/viewer";
		const r = await ensureViewer(ctx, { fetch: () => Promise.reject(new Error("no network")) });
		expect(r).toEqual({ success: true, data: { path: "/dev/viewer", fresh: false } });
	});

	/** A downloaded viewer for each of `versions`; returns where the executable of one is. */
	function downloaded(c: TestContext, ...versions: string[]) {
		const binary = (version: string) =>
			join(c.env.WARDEN_HOME ?? "", "viewer", version, "Warden.app", "Contents", "MacOS", "warden-viewer");
		for (const version of versions) {
			mkdirSync(join(binary(version), ".."), { recursive: true });
			writeFileSync(binary(version), "");
		}
		return binary;
	}
	const noNetwork = () => Promise.reject(new Error("no network"));

	test("from source, the newest viewer already downloaded is used: the last release's can be older than the code", async () => {
		ctx = testContext([]);
		ctx.os = "darwin";
		const binary = downloaded(ctx, "0.22.0-alpha.9", "0.22.0-alpha.10", "0.20.0");
		// a download that left no executable is passed over
		mkdirSync(join(ctx.env.WARDEN_HOME ?? "", "viewer", "0.23.0"), { recursive: true });
		const r = await ensureViewer(ctx, { version: "0.21.0", channel: "dev", fetch: noNetwork });
		expect(r).toEqual({
			success: true,
			data: { path: binary("0.22.0-alpha.10"), fresh: false, version: "0.22.0-alpha.10" },
		});
	});

	test("from source, a viewer older than this version is not used: its own is downloaded", async () => {
		ctx = testContext([]);
		ctx.os = "darwin";
		downloaded(ctx, "0.5.0");
		const urls: string[] = [];
		const r = await ensureViewer(ctx, {
			version: "0.21.0",
			channel: "dev",
			fetch: async (url) => {
				urls.push(String(url));
				return new Response("", { status: 404 });
			},
		});
		expect(r.success).toBe(false);
		expect(urls.join(" ")).toContain("0.21.0");
	});

	test("from source, a newer download wins over the installed app; an equal one does not", async () => {
		ctx = testContext([]);
		ctx.os = "darwin";
		const app = join(ctx.env.HOME ?? "", "Applications", "Warden.app");
		const installed = join(app, "Contents", "MacOS", "warden-viewer");
		mkdirSync(join(installed, ".."), { recursive: true });
		writeFileSync(installed, "");
		writeDesktopRecord(ctx.env, {
			cli: ["/w"],
			wardenHome: "/h",
			version: "0.21.0",
			installed: { app, version: "0.21.0" },
		});
		downloaded(ctx, "0.21.0");
		const same = await ensureViewer(ctx, { version: "0.21.0", channel: "dev", fetch: noNetwork });
		expect(same).toEqual({ success: true, data: { path: installed, fresh: false } });
		const binary = downloaded(ctx, "0.22.0");
		const newer = await ensureViewer(ctx, { version: "0.21.0", channel: "dev", fetch: noNetwork });
		expect(newer).toEqual({ success: true, data: { path: binary("0.22.0"), fresh: false, version: "0.22.0" } });
	});

	test("a released warden never takes another version's viewer", async () => {
		ctx = testContext([]);
		ctx.os = "darwin";
		downloaded(ctx, "0.22.0");
		const r = await ensureViewer(ctx, {
			version: "0.21.0",
			channel: "release",
			fetch: async () => new Response("", { status: 404 }),
		});
		expect(r.success).toBe(false);
	});

	test("no copy and a failed download is an error", async () => {
		ctx = testContext([]);
		ctx.os = "darwin";
		const r = await ensureViewer(ctx, {
			version: "0.0.1",
			fetch: async () => new Response("not found", { status: 404 }),
		});
		expect(r.success).toBe(false);
	});

	test("a released viewer with no executable names WARDEN_VIEWER_PATH and how to build one", async () => {
		ctx = testContext([]);
		ctx.os = "darwin";
		ctx.exec = bunExec;
		const tgz = makeTgz([{ name: "readme", content: "no app in here" }]);
		const sum = createHash("sha256").update(tgz).digest("hex");
		const asset = `warden-viewer-darwin-${process.arch}.tgz`;
		const r = await ensureViewer(ctx, {
			version: "0.0.1",
			fetch: async (url) => new Response(url.endsWith("SHA256SUMS") ? `${sum}  ${asset}\n` : tgz),
		});
		expect(!r.success && r.error).toBe(
			`${asset} has no Warden.app/Contents/MacOS/warden-viewer; set WARDEN_VIEWER_PATH to a viewer built in a warden checkout: \`bun run --cwd apps/desktop tauri:build -- --no-bundle\`, then apps/desktop/src-tauri/target/release/warden-viewer`
		);
	});

	test("an OS without a viewer build is an error", async () => {
		ctx = testContext([]);
		ctx.os = "linux";
		const r = await ensureViewer(ctx, {
			version: "0.0.1",
			arch: "arm64",
			fetch: () => Promise.reject(new Error("asked")),
		});
		expect(!r.success && r.error).toContain("isn't available on linux-arm64 yet");
	});

	test("Linux x64: no display downloads nothing; a missing WebKitGTK is named", async () => {
		ctx = testContext([]);
		ctx.os = "linux";
		const deps = { version: "0.0.1", arch: "x64", channel: "release" as const };
		const headless = await ensureViewer(ctx, { ...deps, fetch: () => Promise.reject(new Error("asked")) });
		expect(!headless.success && headless.error).toContain("no display here");

		ctx.env.DISPLAY = ":0";
		const exe = join(ctx.env.WARDEN_HOME ?? "", "viewer", "0.0.1", "warden-viewer");
		mkdirSync(join(exe, ".."), { recursive: true });
		writeFileSync(exe, "x");
		ctx.exec = fakeExec([[`ldd ${exe}`, { stdout: "\tlibwebkit2gtk-4.1.so.0 => not found\n" }]]);
		const bare = await ensureViewer(ctx, deps);
		expect(!bare.success && bare.error).toContain("libwebkit2gtk-4.1-0");

		ctx.exec = fakeExec([[`ldd ${exe}`, { stdout: "\tlibc.so.6 => /lib/libc.so.6 (0x1)\n" }]]);
		expect(await ensureViewer(ctx, deps)).toEqual({ success: true, data: { path: exe, fresh: false } });
	});

	test.skipIf(process.arch !== "x64")(
		"WSL on x64: the Windows viewer, downloaded to %LOCALAPPDATA%\\warden\\viewer on the Windows drive",
		async () => {
			ctx = testContext([]);
			ctx.os = "linux";
			ctx.env.WSL_DISTRO_NAME = "Ubuntu";
			const root = join(ctx.env.WARDEN_HOME ?? "", "mnt-c", "Users", "chris", "AppData", "Local");
			const calls: string[][] = [];
			ctx.exec = fakeExec(
				[
					["cmd.exe /d /c echo %LOCALAPPDATA%", { stdout: "C:\\Users\\chris\\AppData\\Local\r\n" }],
					["wslpath -u C:\\Users\\chris\\AppData\\Local", { stdout: `${root}\n` }],
				],
				calls
			);
			const asked: string[] = [];
			const r = await ensureViewer(ctx, {
				version: "0.0.1",
				fetch: async (url) => {
					asked.push(url);
					return new Response("", { status: 404 });
				},
			});
			expect(r.success).toBe(false);
			expect(asked).toEqual(["https://github.com/delacournz/warden/releases/download/v0.0.1/SHA256SUMS"]);
			expect(calls.map((c) => c[0])).toEqual(["cmd.exe", "wslpath"]);

			// once extracted there, it is found without a download
			const exe = join(root, "warden", "viewer", "0.0.1", "warden-viewer.exe");
			mkdirSync(join(exe, ".."), { recursive: true });
			writeFileSync(exe, "x");
			const found = await ensureViewer(ctx, { version: "0.0.1", fetch: () => Promise.reject(new Error("offline")) });
			expect(found).toEqual({ success: true, data: { path: exe, fresh: false } });
		}
	);

	test("WSL without interop falls back to $WARDEN_HOME/viewer", async () => {
		ctx = testContext([]);
		ctx.os = "linux";
		ctx.exec = fakeExec([]);
		const asked: string[] = [];
		const r = await ensureViewer(ctx, {
			version: "0.0.1",
			osrelease: () => "5.15.167.4-microsoft-standard-WSL2",
			fetch: async (url) => {
				asked.push(url);
				return new Response("", { status: 404 });
			},
		});
		expect(r.success).toBe(false);
		expect(asked.length).toBe(process.arch === "x64" ? 1 : 0);
	});
});
