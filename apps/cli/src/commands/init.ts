import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DEFAULT_SPECS_DIR } from "@delacour/warden-core/affected/affected.defaults";
import { checkAppId } from "@delacour/warden-core/builds/app-id";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { z } from "zod";
import { type Command, defineCommand } from "../command";
import type { CommandContext } from "../context";
import { devInstallCommand, expoInstallCommand, missingPackages } from "../expo-app";
import { emit, note, reportError, success, warn } from "../output";
import { currentBuild } from "../update/build-info";
import { projectStart } from "./app";
import { type InitApp, SMOKE_SPEC_SOURCE, wardenConfigSource, withWardenIgnores } from "./init.data";

const PLATFORMS = ["ios", "android"] as const;
type InitPlatform = (typeof PLATFORMS)[number];

type InitOpts = {
	project?: string;
	bundleId?: string;
	platform?: string;
	force?: true;
	dryRun?: true;
	json?: true;
};

const APP_CONFIG_FILES = ["app.config.ts", "app.config.js", "app.config.mjs", "app.config.cjs"];
const WARDEN_CONFIG_FILES = [
	"warden.config.ts",
	"warden.config.mts",
	"warden.config.js",
	"warden.config.mjs",
	"warden.config.json",
];
const TS_SPEC = /\.e2e\.tsx?$/;

const appJsonSchema = z.looseObject({
	expo: z
		.looseObject({
			name: z.string().optional(),
			slug: z.string().optional(),
			ios: z.looseObject({ bundleIdentifier: z.string().optional() }).optional(),
			android: z.looseObject({ package: z.string().optional() }).optional(),
		})
		.optional(),
});

type AppJson = z.infer<typeof appJsonSchema>;

/** `app.json` of `root` (undefined: the app only has a dynamic `app.config.*`). */
function readAppJson(root: string): Result<AppJson | undefined> {
	const path = join(root, "app.json");
	if (!existsSync(path)) {
		return APP_CONFIG_FILES.some((f) => existsSync(join(root, f)))
			? ok(undefined)
			: err(`no app.json / app.config.* in ${root} — run in the Expo app's root or pass --project <dir>`);
	}
	try {
		const parsed = appJsonSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
		return parsed.success ? ok(parsed.data) : err(`${path}: not an Expo app.json`);
	} catch (error) {
		return err(`${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** `appJson` with `id` filled in for the platforms that have none; undefined when nothing changes. */
function withBundleId(appJson: AppJson, id: string | undefined): AppJson | undefined {
	const expo = appJson.expo ?? {};
	if (id === undefined || (expo.ios?.bundleIdentifier && expo.android?.package)) return undefined;
	return {
		...appJson,
		expo: {
			...expo,
			ios: { ...expo.ios, bundleIdentifier: expo.ios?.bundleIdentifier ?? id },
			android: { ...expo.android, package: expo.android?.package ?? id },
		},
	};
}

/** What to do when `--bundle-id` does not fit a platform init would fill it in for. */
const FLAG_ID_FIX: Record<InitPlatform, string> = {
	android:
		"init fills it in for Android too: pass an id that fits both platforms (com.example.app), or set expo.android.package in app.json first",
	ios: "init fills it in for iOS too: pass an id that fits both platforms (com.example.app), or set expo.ios.bundleIdentifier in app.json first",
};

/** `--bundle-id` must be an app id for each platform it would be used for (the ones the app has no id for yet). */
function checkFlagId(appJson: AppJson | undefined, id: string | undefined): Result<undefined> {
	if (id === undefined) return ok(undefined);
	const expo = appJson?.expo ?? {};
	const missing: InitPlatform[] = [
		...(expo.ios?.bundleIdentifier ? [] : (["ios"] as const)),
		...(expo.android?.package ? [] : (["android"] as const)),
	];
	for (const platform of missing) {
		const checked = checkAppId(id, platform, "--bundle-id");
		if (!checked.success) return err(`${checked.error}. ${FLAG_ID_FIX[platform]}`);
	}
	return ok(undefined);
}

/** The app's `app.json` (if any), once `--bundle-id` is known to fit the platforms it would fill. */
function readForInit(root: string, id: string | undefined): ReturnType<typeof readAppJson> {
	const read = readAppJson(root);
	if (!read.success) return read;
	const flag = checkFlagId(read.data, id);
	return flag.success ? read : flag;
}

type Plan = {
	app: InitApp;
	/** relative path → content, in write order */
	files: Array<{ path: string; content: string; exists: boolean }>;
	/** rewritten `app.json`, when `--bundle-id` filled in a missing id */
	appJson?: string;
	/** `.gitignore` with warden's line added, when it lacks it */
	gitignore?: string;
};

const isPlatform = (value: string): value is InitPlatform => PLATFORMS.some((p) => p === value);

const hasSpecs = (dir: string): boolean =>
	existsSync(dir) && readdirSync(dir, { recursive: true }).some((entry) => TS_SPEC.test(String(entry)));

/** The app's `.gitignore` as init would leave it; undefined when nothing changes. */
function plannedIgnores(root: string): string | undefined {
	const path = join(root, ".gitignore");
	return withWardenIgnores(existsSync(path) ? readFileSync(path, "utf8") : undefined);
}

/** What init would write for the app in `root`. */
function plan(root: string, opts: InitOpts, platform: InitPlatform): Result<Plan> {
	const read = readForInit(root, opts.bundleId);
	if (!read.success) return read;
	const updated = read.data ? withBundleId(read.data, opts.bundleId) : undefined;
	const expo = (updated ?? read.data)?.expo;
	const ios = expo?.ios?.bundleIdentifier ?? opts.bundleId;
	const android = expo?.android?.package ?? opts.bundleId;
	const bundleId = { ...(ios ? { ios } : {}), ...(android ? { android } : {}) };
	if (ios === undefined && android === undefined)
		return err("the app has no bundle id yet — pass --bundle-id <id> (e.g. com.example.app; written to app.json)");
	if (platform === "android" && android === undefined)
		return err(
			"the app has no Android package yet — pass --bundle-id <id> (e.g. com.example.app; written to app.json)"
		);
	const app: InitApp = { name: expo?.slug ?? expo?.name ?? basename(root), bundleId };
	// a config in another format is the user's: never replaced by the .ts starter
	const foreign = WARDEN_CONFIG_FILES.find((f) => f !== "warden.config.ts" && existsSync(join(root, f)));
	const smoke = join(DEFAULT_SPECS_DIR, "smoke.e2e.ts");
	const files = [
		...(foreign ? [] : [{ path: "warden.config.ts", content: wardenConfigSource(app, { platform }) }]),
		...(hasSpecs(join(root, DEFAULT_SPECS_DIR)) ? [] : [{ path: smoke, content: SMOKE_SPEC_SOURCE }]),
	].map((file) => ({ ...file, exists: existsSync(join(root, file.path)) }));
	const gitignore = plannedIgnores(root);
	return ok({
		app,
		files,
		...(updated ? { appJson: `${JSON.stringify(updated, null, 2)}\n` } : {}),
		...(gitignore !== undefined ? { gitignore } : {}),
	});
}

/**
 * Install commands for what `warden dev` / `warden e2e` need and the app doesn't list.
 * `@delacour/warden-e2e` is pinned to this warden's version: the spec preload refuses any other.
 */
function installCommands(root: string): string[] {
	const dev = missingPackages(root, ["expo-dev-client"]);
	const e2e = missingPackages(root, ["@delacour/warden-e2e"]);
	return [
		...(dev.length > 0 ? [expoInstallCommand(root, dev).join(" ")] : []),
		...(e2e.length > 0
			? [
					devInstallCommand(
						root,
						e2e.map((name) => `${name}@${currentBuild().version}`)
					).join(" "),
				]
			: []),
	];
}

/**
 * `warden init`: make an Expo app ready for `warden dev` / `warden e2e`. Writes the bundle id into
 * `app.json` when it has none (`--bundle-id`), a starter `warden.config.ts`, a first
 * `@delacour/warden-e2e` spec and a `.gitignore` line for by-hand spec output. Existing files are kept
 * unless `--force` (`.gitignore` is only ever appended to); packages are never installed, only named.
 */
function init(ctx: CommandContext, opts: InitOpts): number {
	const fail = (message: string) => {
		reportError(ctx, "init", message);
		return 1;
	};
	const start = projectStart(ctx, opts.project);
	if (!start.success) return fail(start.error);
	const root = start.data;
	const platform = opts.platform ?? "ios";
	if (!isPlatform(platform)) return fail(`--platform must be ios or android, got "${platform}"`);
	const planned = plan(root, opts, platform);
	if (!planned.success) return fail(planned.error);
	const { files, appJson, gitignore } = planned.data;
	const dry = opts.dryRun === true;
	const verb = dry ? "would write" : "wrote";
	const write = (path: string, content: string) => {
		if (!dry) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), content);
		}
		(dry ? note : success)(ctx, `warden init: ${verb} ${path}`);
	};
	if (appJson !== undefined) write("app.json", appJson);
	const written: string[] = [];
	const skipped: string[] = [];
	for (const file of files) {
		if (file.exists && !opts.force) {
			skipped.push(file.path);
			note(ctx, `warden init: kept ${file.path} (--force overwrites)`);
			continue;
		}
		write(file.path, file.content);
		written.push(file.path);
	}
	if (gitignore !== undefined) {
		write(".gitignore", gitignore);
		written.push(".gitignore");
	}
	const install = installCommands(root);
	for (const command of install) warn(ctx, `warden init: install first: ${command}`);
	const steps = [
		...(install.length > 0 ? ["install the packages named above"] : []),
		"add testID and accessible to the views a spec taps or asserts on",
		"warden e2e (runs the e2e/ specs; the first run builds the app)",
	];
	note(ctx, `warden init: next:\n${steps.map((step, i) => `  ${i + 1}. ${step}`).join("\n")}`);
	note(ctx, "warden init: to try the app by hand first: warden dev");
	if (opts.json) emit(ctx, true, { root, written, skipped, install }, "");
	return 0;
}

export const initCommand: Command = defineCommand({
	name: "init",
	group: "Setup",
	summary: "set an Expo app up for warden dev / warden e2e (warden.config.ts, a first spec)",
	register: (cmd, ctx, done) => {
		cmd
			.option("--project <dir>", "the Expo app's directory (default: cwd)")
			.option("--bundle-id <id>", "bundle id / package for an app that has none yet (written to app.json)")
			.option("--platform <platform>", "platform of the e2e suite: ios or android (default: ios)")
			.option("--force", "overwrite files that already exist")
			.option("--dry-run", "print what would be written, write nothing")
			.option("--json", "machine-readable output")
			.addHelpText("after", "\nExample:\n  warden init --bundle-id com.example.app\n  warden init --platform android")
			.action((opts) => done(init(ctx, opts)));
	},
});
