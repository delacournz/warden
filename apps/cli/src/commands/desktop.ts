import { join } from "node:path";
import { wardenHome } from "@delacour/warden-core/store";
import type { AsyncResult } from "@delacour/warden-types/result";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import type { DesktopJson } from "../contracts/desktop.schema";
import { SCHEMA_VERSIONS } from "../contracts/versions";
import { emit, reportError } from "../output";
import { selfCommand } from "../self-command";
import { currentBuild } from "../update/build-info";
import { type DesktopRecord, readDesktopRecord, toolEnv, writeDesktopRecord } from "../viewer/desktop-record";
import type { ViewerBinary } from "../viewer/ensure";

type DesktopOpts = { install?: true; json?: true };

export type DesktopDeps = {
	version?: string;
	self?: () => string[];
	/** locate or download the app (default `viewer/ensure.ts` `ensureViewer`) */
	ensure?: (ctx: CommandContext) => AsyncResult<ViewerBinary>;
	/** copy a `.app` bundle over `to` (default `ditto`) */
	copyApp?: (ctx: CommandContext, from: string, to: string) => AsyncResult<void>;
	/** start the app detached (default `Bun.spawn`, unref'd) */
	launch?: (cmd: string[]) => void;
};

/** Where the executable sits inside a macOS bundle. */
const MAC_EXE = join("Contents", "MacOS", "warden-viewer");

/** The `.app` directory around a macOS executable, or `undefined` (Windows' bare exe). */
export function appBundleOf(binary: string): string | undefined {
	const at = binary.indexOf(".app/");
	return at === -1 ? undefined : binary.slice(0, at + ".app".length);
}

async function dittoApp(ctx: CommandContext, from: string, to: string): AsyncResult<void> {
	const r = await ctx.exec(["ditto", from, to], { timeoutMs: 120_000 });
	return r.exitCode === 0
		? { success: true, data: undefined }
		: { success: false, error: r.stderr.trim() || `ditto exited ${r.exitCode}` };
}

function spawnDetached(cmd: string[]): void {
	const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
	proc.unref();
}

async function defaultEnsure(ctx: CommandContext): AsyncResult<ViewerBinary> {
	const { ensureViewer } = await import("../viewer/ensure");
	return ensureViewer(ctx);
}

/**
 * Where the app opens from: the downloaded copy, or `~/Applications/Warden.app` after copying it there
 * (`--install`, or refreshing an install from an older warden). `version` is the downloaded copy's.
 */
async function placeApp(
	ctx: CommandContext,
	deps: DesktopDeps,
	downloaded: string,
	version: string,
	install: boolean
): AsyncResult<{ binary: string; installed?: DesktopRecord["installed"] }> {
	const previous = readDesktopRecord(ctx.env)?.installed;
	const target = install
		? join(ctx.env.HOME ?? "~", "Applications", "Warden.app")
		: previous && previous.version !== version
			? previous.app
			: undefined;
	const bundle = appBundleOf(downloaded);
	if (target === undefined || bundle === undefined || bundle === target)
		return { success: true, data: { binary: downloaded } };
	const copied = await (deps.copyApp ?? dittoApp)(ctx, bundle, target);
	if (!copied.success) return { success: false, error: `could not copy Warden.app to ${target}: ${copied.error}` };
	return { success: true, data: { binary: join(target, MAC_EXE), installed: { app: target, version } } };
}

/**
 * Start the app's dashboard. On Linux its launcher is waited for (it exits once the window is up), because a
 * distro without WebKitGTK cannot load the app at all and a detached start would hide that.
 */
async function open(ctx: CommandContext, deps: DesktopDeps, binary: string, waited: boolean): AsyncResult<void> {
	const cmd = [binary, "--dashboard"];
	if (!waited) {
		(deps.launch ?? spawnDetached)(cmd);
		return { success: true, data: undefined };
	}
	const r = await ctx.exec(cmd, { timeoutMs: 60_000 });
	if (r.exitCode === 0) return { success: true, data: undefined };
	const why = r.stderr.trim() || `it exited ${r.exitCode}`;
	const { libraryHint } = await import("../viewer/linux-ready");
	return { success: false, error: `the Warden app could not open: ${why}${libraryHint(why)}` };
}

/**
 * Where the record goes and what it says about WSL. Under WSL the app is the Windows one, which reads the Windows
 * user folder and reaches this CLI through `wsl.exe`.
 */
async function recordPlace(
	ctx: CommandContext,
	binary: string,
	wsl: boolean
): AsyncResult<{ env: Readonly<Record<string, string | undefined>>; wsl?: DesktopRecord["wsl"] }> {
	if (!wsl) return { success: true, data: { env: ctx.env } };
	const distro = ctx.env.WSL_DISTRO_NAME;
	const { wslWindowsFolder } = await import("../viewer/ensure");
	const profile = await wslWindowsFolder(ctx, "USERPROFILE");
	if (!distro || profile === undefined) {
		const error =
			"could not find your Windows user folder from WSL: run warden desktop in a normal WSL shell, with Windows interop on (/etc/wsl.conf [interop] enabled=true)";
		return { success: false, error };
	}
	return { success: true, data: { env: { HOME: profile }, wsl: { distro, viewer: binary } } };
}

/**
 * `warden desktop`: open the Warden app's dashboard (sessions on this machine, start / view / release them).
 * `--install` (macOS) copies `Warden.app` into `~/Applications` so Spotlight, Launchpad and the Dock open it; an
 * installed copy from an older warden is refreshed here. Either way `~/.warden/desktop.json` records how the app
 * reaches this CLI. Under WSL it is the Windows app, and that record is in the Windows user folder.
 */
async function desktop(ctx: CommandContext, deps: DesktopDeps, opts: DesktopOpts): Promise<number> {
	const fail = (error: string): number => {
		reportError(ctx, "desktop", error);
		return 1;
	};
	const platform = ctx.os ?? process.platform;
	if (opts.install && platform !== "darwin") return fail("--install is macOS only: run warden desktop without it");
	const wsl = platform === "linux" && (await import("../viewer/ensure")).underWsl(ctx);
	const ensured = await (deps.ensure ?? defaultEnsure)(ctx);
	if (!ensured.success) return fail(ensured.error);
	return openApp(ctx, deps, opts, { wsl, waited: platform === "linux" && !wsl, ensured: ensured.data });
}

/** Place the app, record how it reaches this CLI, open it and say so. */
async function openApp(
	ctx: CommandContext,
	deps: DesktopDeps,
	opts: DesktopOpts,
	app: { wsl: boolean; waited: boolean; ensured: ViewerBinary }
): Promise<number> {
	const fail = (error: string): number => {
		reportError(ctx, "desktop", error);
		return 1;
	};
	const version = deps.version ?? currentBuild().version;
	const placed = await placeApp(ctx, deps, app.ensured.path, app.ensured.version ?? version, opts.install === true);
	if (!placed.success) return fail(placed.error);
	const { binary, installed } = placed.data;

	const place = await recordPlace(ctx, binary, app.wsl);
	if (!place.success) return fail(place.error);
	writeDesktopRecord(place.data.env, {
		cli: (deps.self ?? (() => selfCommand()))(),
		wardenHome: wardenHome(ctx.env),
		version,
		env: toolEnv(ctx.env),
		...(installed ? { installed } : {}),
		...(place.data.wsl ? { wsl: place.data.wsl } : {}),
	});
	const opened = await open(ctx, deps, binary, app.waited);
	if (!opened.success) return fail(opened.error);
	const path = appBundleOf(binary) ?? binary;
	emit(
		ctx,
		opts.json === true,
		{
			schemaVersion: SCHEMA_VERSIONS["warden.desktop"],
			app: path,
			installed: installed !== undefined,
		} satisfies DesktopJson,
		installed ? `installed ${path}; opened the Warden dashboard` : "opened the Warden dashboard"
	);
	return 0;
}

export function createDesktopCommand(deps: DesktopDeps = {}) {
	return defineCommand({
		name: "desktop",
		group: "Devices",
		summary: "open the Warden desktop app's dashboard: every device session here, start / view / release them",
		register: (cmd, ctx, done) => {
			cmd
				.option("--install", "macOS: copy Warden.app into ~/Applications (Spotlight, Dock) and open it")
				.option("--json", "machine-readable output")
				.action(async (opts) => done(await desktop(ctx, deps, opts)));
		},
	});
}

export const desktopCommand = createDesktopCommand();
