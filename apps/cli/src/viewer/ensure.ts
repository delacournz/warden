import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { wardenHome } from "@delacour/warden-core/store";
import type { AsyncResult } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { isWsl, viewerTarget } from "../npm/viewer";
import { selfCommand } from "../self-command";
import { withSpinner } from "../spinner-context";
import { type BuildInfo, currentBuild } from "../update/build-info";
import type { Fetch } from "../update/npm-registry";
import { compareVersions } from "../update/version";
import { readDesktopRecord, recordRunnable, toolEnv, writeDesktopRecord } from "./desktop-record";
import { missingLibraries, noDisplay } from "./linux-ready";
import { fetchViewer, type LocateViewerInput, locateViewer, newestViewer, tarExtractViewer } from "./locate";

export type EnsureViewerDeps = {
	fetch?: Fetch;
	version?: string;
	/** default `process.arch` */
	arch?: string;
	/** where this warden came from (default `currentBuild()`) */
	channel?: BuildInfo["channel"];
	/** `/proc/sys/kernel/osrelease` (default: read it, only when `ctx.os` is unset, i.e. the real OS) */
	osrelease?: () => string;
	/** argv that runs this warden, recorded for the dashboard (default `selfCommand()`) */
	self?: () => string[];
};

/** `warden desktop --install`'s copy, when it came from `version` and is still there. */
function installedApp(env: Readonly<Record<string, string | undefined>>, version: string): string | undefined {
	const installed = readDesktopRecord(env)?.installed;
	if (installed?.version !== version) return undefined;
	const binary = join(installed.app, "Contents", "MacOS", "warden-viewer");
	return existsSync(binary) ? binary : undefined;
}

/**
 * Best effort: the dashboard can still find the CLI on PATH without it. Only when there is no record or its CLI is
 * gone: `warden desktop` owns it, so a one-off `warden view` from a worktree never takes it over.
 */
function record(ctx: CommandContext, version: string, self: () => string[]): void {
	const current = readDesktopRecord(ctx.env);
	if (current && recordRunnable(current)) return;
	try {
		writeDesktopRecord(ctx.env, { cli: self(), wardenHome: wardenHome(ctx.env), version, env: toolEnv(ctx.env) });
	} catch {}
}

export type ViewerBinary = {
	path: string;
	/** downloaded just now (its first launch: give it longer to connect) */
	fresh: boolean;
	/** the version it was downloaded for, when that is newer than this warden's (only from source) */
	version?: string;
};

/** Running under WSL: its env, or (for the real OS only, never a test's `ctx.os`) the kernel's name. */
export function underWsl(ctx: CommandContext): boolean {
	return isWsl(ctx.os ?? process.platform, ctx.env, ctx.os === undefined ? readOsRelease() : "");
}

function readOsRelease(): string {
	try {
		return readFileSync("/proc/sys/kernel/osrelease", "utf8");
	} catch {
		return "";
	}
}

/**
 * Under WSL, the folder the Windows viewer goes in: `%LOCALAPPDATA%\warden\viewer` as a `/mnt/<drive>/…` path, so
 * Windows runs the `.exe` from its own disk rather than over `\\wsl$`. `undefined` (no interop, no `wslpath`) keeps
 * the default `$WARDEN_HOME/viewer`, which works, only slower to start.
 */
export async function wslViewerRoot(ctx: CommandContext): Promise<string | undefined> {
	const local = await wslWindowsFolder(ctx, "LOCALAPPDATA");
	return local === undefined ? undefined : join(local, "warden", "viewer");
}

/** Under WSL, the folder a Windows variable names (`USERPROFILE`, `LOCALAPPDATA`) as a `/mnt/<drive>/…` path. */
export async function wslWindowsFolder(ctx: CommandContext, variable: string): Promise<string | undefined> {
	// cmd.exe warns on a `\\wsl$` cwd; run it from the Windows drive when there is one.
	const cwd = existsSync("/mnt/c") ? { cwd: "/mnt/c" } : {};
	const echoed = await ctx.exec(["cmd.exe", "/d", "/c", "echo", `%${variable}%`], { ...cwd, timeoutMs: 10_000 });
	const windows = echoed.stdout.trim();
	if (echoed.exitCode !== 0 || windows === "" || windows.includes("%")) return undefined;
	const converted = await ctx.exec(["wslpath", "-u", windows], { timeoutMs: 10_000 });
	const unix = converted.stdout.trim();
	if (converted.exitCode !== 0 || !unix.startsWith("/")) return undefined;
	return unix;
}

/**
 * The viewer executable for this Mac / PC: `WARDEN_VIEWER_PATH`, the copy already downloaded, or a download of this
 * warden version's release asset under a spinner. Under WSL (x64) that is the Windows viewer, kept on the Windows
 * drive. A warden run from source first takes the newest copy a later version downloaded, before an installed app too:
 * its own version is the last release's, whose viewer can be older than the code. An error: no build for this OS,
 * offline, no release; on Linux also no display, or a library the app needs is not installed.
 */
export async function ensureViewer(ctx: CommandContext, deps: EnsureViewerDeps = {}): AsyncResult<ViewerBinary> {
	const platform = ctx.os ?? process.platform;
	const arch = deps.arch ?? process.arch;
	const osrelease = deps.osrelease ?? (() => (ctx.os === undefined ? readOsRelease() : ""));
	const wsl = !ctx.env.WARDEN_VIEWER_PATH && isWsl(platform, ctx.env, osrelease());
	const viewerRoot = wsl && arch === "x64" ? await wslViewerRoot(ctx) : undefined;
	const input = {
		env: ctx.env,
		platform,
		arch,
		version: deps.version ?? currentBuild().version,
		wardenHome: wardenHome(ctx.env),
		wsl,
		...(viewerRoot !== undefined ? { viewerRoot } : {}),
	};
	const target = viewerTarget(platform, arch, wsl);
	const linux = !ctx.env.WARDEN_VIEWER_PATH && target.success && target.data === "linux-x64";
	const blocked = linux ? noDisplay(ctx.env) : undefined;
	if (blocked !== undefined) return { success: false, error: blocked };
	const app = await findOrDownload(ctx, deps, input);
	if (!linux || !app.success) return app;
	const missing = await missingLibraries(ctx.exec, app.data.path);
	return missing === undefined ? app : { success: false, error: missing };
}

async function findOrDownload(
	ctx: CommandContext,
	deps: EnsureViewerDeps,
	input: LocateViewerInput
): AsyncResult<ViewerBinary> {
	const self = deps.self ?? (() => selfCommand());
	const fromSource = (deps.channel ?? currentBuild().channel) === "dev";
	const newest = fromSource && !ctx.env.WARDEN_VIEWER_PATH ? newestViewer(input) : undefined;
	if (newest && compareVersions(newest.version, input.version) > 0) {
		record(ctx, input.version, self);
		return { success: true, data: { path: newest.binary, fresh: false, version: newest.version } };
	}
	const installed =
		!ctx.env.WARDEN_VIEWER_PATH && input.platform === "darwin" ? installedApp(ctx.env, input.version) : undefined;
	const found = installed ?? locateViewer(input);
	if (found) {
		record(ctx, input.version, self);
		return { success: true, data: { path: found, fresh: false } };
	}
	return withSpinner(ctx, "downloading the Warden desktop app…", async (sctx, spinner) => {
		const fetched = await fetchViewer({
			...input,
			fetch: deps.fetch ?? ((url) => fetch(url)),
			extract: (target) => tarExtractViewer(sctx.exec, target),
		});
		if (fetched.success) record(ctx, input.version, self);
		if (fetched.success) spinner.succeed(`downloaded the Warden desktop app (${fetched.data.url})`);
		else spinner.fail("viewer download failed");
		return fetched.success ? { success: true as const, data: { path: fetched.data.binary, fresh: true } } : fetched;
	});
}
