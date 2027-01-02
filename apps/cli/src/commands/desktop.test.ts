import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expectContract } from "../contracts/contracts.testing";
import { type TestContext, testContext } from "../testing";
import { readDesktopRecord, writeDesktopRecord } from "../viewer/desktop-record";
import { appBundleOf, createDesktopCommand, type DesktopDeps } from "./desktop";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

const DOWNLOADED = "/wh/viewer/1.2.0/Warden.app/Contents/MacOS/warden-viewer";

function harness(argv: string[], opts: { os?: NodeJS.Platform; ensure?: "ok" | "fail"; path?: string } = {}) {
	const ctx = testContext(argv);
	ctxs.push(ctx);
	ctx.os = opts.os ?? "darwin";
	const launched: string[][] = [];
	const copies: Array<[string, string]> = [];
	const deps: DesktopDeps = {
		version: "1.2.0",
		self: () => ["/bin/warden"],
		ensure: async () =>
			opts.ensure === "fail"
				? { success: false, error: "the Warden desktop app isn't available on linux-arm64 yet" }
				: { success: true, data: { path: opts.path ?? DOWNLOADED, fresh: false } },
		copyApp: async (_ctx, from, to) => {
			copies.push([from, to]);
			return { success: true, data: undefined };
		},
		launch: (cmd) => {
			launched.push(cmd);
		},
	};
	return { ctx, deps, launched, copies, cmd: createDesktopCommand(deps) };
}

describe("appBundleOf", () => {
	test("the .app around a macOS executable; none for a bare exe", () => {
		expect(appBundleOf(DOWNLOADED)).toBe("/wh/viewer/1.2.0/Warden.app");
		expect(appBundleOf("C:/w/warden-viewer.exe")).toBeUndefined();
	});
});

describe("warden desktop", () => {
	test("opens the dashboard and records how the app finds this CLI", async () => {
		const h = harness([]);
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.launched).toEqual([[DOWNLOADED, "--dashboard"]]);
		expect(readDesktopRecord(h.ctx.env)).toMatchObject({
			cli: ["/bin/warden"],
			wardenHome: h.ctx.env.WARDEN_HOME ?? "",
			version: "1.2.0",
		});
		expect(h.copies).toEqual([]);
	});

	test("--install copies Warden.app into ~/Applications and opens that copy", async () => {
		const h = harness(["--install", "--json"]);
		expect(await h.cmd.run(h.ctx)).toBe(0);
		const app = join(h.ctx.env.HOME ?? "", "Applications", "Warden.app");
		expect(h.copies).toEqual([["/wh/viewer/1.2.0/Warden.app", app]]);
		expect(h.launched).toEqual([[join(app, "Contents/MacOS/warden-viewer"), "--dashboard"]]);
		expect(readDesktopRecord(h.ctx.env)?.installed).toEqual({ app, version: "1.2.0" });
		const doc = JSON.parse(h.ctx.stdout.join(""));
		expect(doc).toMatchObject({ app, installed: true });
		expectContract("warden.desktop", { ...doc, app: "/Users/me/Applications/Warden.app" }, { name: "install" });
	});

	test("--install records the version of the viewer it copied, not the CLI's", async () => {
		const h = harness(["--install"]);
		const ensure = async () => ({ success: true as const, data: { path: DOWNLOADED, fresh: false, version: "1.3.0" } });
		expect(await createDesktopCommand({ ...h.deps, ensure }).run(h.ctx)).toBe(0);
		expect(readDesktopRecord(h.ctx.env)).toMatchObject({ version: "1.2.0", installed: { version: "1.3.0" } });
	});

	test("an installed copy from an older warden is refreshed before it opens", async () => {
		const h = harness([]);
		const app = join(h.ctx.env.HOME ?? "", "Applications", "Warden.app");
		writeDesktopRecord(h.ctx.env, {
			cli: ["/old"],
			wardenHome: "/wh",
			version: "1.1.0",
			installed: { app, version: "1.1.0" },
		});
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.copies).toEqual([["/wh/viewer/1.2.0/Warden.app", app]]);
		expect(readDesktopRecord(h.ctx.env)?.installed?.version).toBe("1.2.0");
	});

	const WINDOWS_EXE = "/mnt/c/Users/chris/AppData/Local/warden/viewer/1.2.0/warden-viewer.exe";

	function wslHarness(argv: string[], interop = true) {
		const h = harness(argv, { os: "linux", path: WINDOWS_EXE });
		h.ctx.env.WSL_DISTRO_NAME = "Ubuntu-24.04";
		h.ctx.env.PATH = "/usr/bin";
		const profile = join(h.ctx.env.HOME ?? "", "mnt-c", "Users", "chris");
		mkdirSync(profile, { recursive: true });
		h.ctx.exec = async (cmd) => {
			const line = cmd.join(" ");
			if (!interop) return { exitCode: 127, stdout: "", stderr: "not found" };
			if (line.startsWith("cmd.exe")) return { exitCode: 0, stdout: "C:\\Users\\chris\r\n", stderr: "" };
			return { exitCode: 0, stdout: `${profile}\n`, stderr: "" };
		};
		return { ...h, profile };
	}

	test("under WSL the Windows app opens, and finds this CLI through a record in the Windows profile", async () => {
		const h = wslHarness([]);
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(h.launched).toEqual([[WINDOWS_EXE, "--dashboard"]]);
		expect(readDesktopRecord({ HOME: h.profile })).toEqual({
			cli: ["/bin/warden"],
			wardenHome: h.ctx.env.WARDEN_HOME ?? "",
			version: "1.2.0",
			env: { PATH: "/usr/bin" },
			wsl: { distro: "Ubuntu-24.04", viewer: WINDOWS_EXE },
		});
		expect(readDesktopRecord(h.ctx.env)).toBeUndefined();
	});

	test("under WSL with no interop there is no Windows profile to write to: exit 1, nothing opens", async () => {
		const h = wslHarness([], false);
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.ctx.stderr.join("\n")).toContain("could not find your Windows user folder");
		expect(h.launched).toEqual([]);
	});

	test("on Linux it opens the Linux app and waits for it to say it is up", async () => {
		const h = harness([], { os: "linux", path: "/wh/viewer/1.2.0/warden-viewer" });
		const ran: string[][] = [];
		h.ctx.exec = async (cmd) => {
			ran.push([...cmd]);
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		expect(await h.cmd.run(h.ctx)).toBe(0);
		expect(ran).toEqual([["/wh/viewer/1.2.0/warden-viewer", "--dashboard"]]);
		expect(h.launched).toEqual([]);
		expect(readDesktopRecord(h.ctx.env)?.wsl).toBeUndefined();
	});

	test("on Linux without WebKitGTK it says which package is missing", async () => {
		const h = harness([], { os: "linux", path: "/wh/viewer/1.2.0/warden-viewer" });
		h.ctx.exec = async () => ({
			exitCode: 127,
			stdout: "",
			stderr: "error while loading shared libraries: libwebkit2gtk-4.1.so.0: cannot open shared object file",
		});
		expect(await h.cmd.run(h.ctx)).toBe(1);
		const said = h.ctx.stderr.join("\n");
		expect(said).toContain("libwebkit2gtk-4.1.so.0");
		expect(said).toContain("libwebkit2gtk-4.1-0");
	});

	test("--install is macOS only", async () => {
		const h = harness(["--install"], { os: "linux" });
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.ctx.stderr.join("\n")).toContain("--install is macOS only");
		expect(h.launched).toEqual([]);
	});

	test("no app build to run: exit 1 with why", async () => {
		const h = harness([], { ensure: "fail" });
		expect(await h.cmd.run(h.ctx)).toBe(1);
		expect(h.ctx.stderr.join("\n")).toContain("isn't available on linux");
	});
});
