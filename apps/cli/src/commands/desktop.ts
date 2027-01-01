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
 * `warden desktop`: open the Warden app's dashboard (sessions on this machine, start / view / release them).
 * `--install` (macOS) copies `Warden.app` into `~/Applications` so Spotlight, Launchpad and the Dock open it; an
 * installed copy from an older warden is refreshed here. Either way `~/.warden/desktop.json` records how the app
 * reaches this CLI.
 */
async function desktop(ctx: CommandContext, deps: DesktopDeps, opts: DesktopOpts): Promise<number> {
	const platform = ctx.os ?? process.platform;
	// Under WSL the Windows app would read the Windows %USERPROFILE%, not this record, and could not run a Linux CLI.
	if (platform !== "darwin") {
		reportError(ctx, "desktop", "warden desktop is macOS only for now (warden view still works under WSL)");
		return 1;
	}
	const ensured = await (deps.ensure ?? defaultEnsure)(ctx);
	if (!ensured.success) {
		reportError(ctx, "desktop", ensured.error);
		return 1;
	}
	const version = deps.version ?? currentBuild().version;
	const placed = await placeApp(ctx, deps, ensured.data.path, ensured.data.version ?? version, opts.install === true);
	if (!placed.success) {
		reportError(ctx, "desktop", placed.error);
		return 1;
	}
	const { binary, installed } = placed.data;

	writeDesktopRecord(ctx.env, {
		cli: (deps.self ?? (() => selfCommand()))(),
		wardenHome: wardenHome(ctx.env),
		version,
		env: toolEnv(ctx.env),
		...(installed ? { installed } : {}),
	});
	(deps.launch ?? spawnDetached)([binary, "--dashboard"]);
	const app = appBundleOf(binary) ?? binary;
	emit(
		ctx,
		opts.json === true,
		{ schemaVersion: SCHEMA_VERSIONS["warden.desktop"], app, installed: installed !== undefined } satisfies DesktopJson,
		installed ? `installed ${app}; opened the Warden dashboard` : "opened the Warden dashboard"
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
				.option("--install", "copy Warden.app into ~/Applications (Spotlight, Dock) and open it")
				.option("--json", "machine-readable output")
				.action(async (opts) => done(await desktop(ctx, deps, opts)));
		},
	});
}

export const desktopCommand = createDesktopCommand();
