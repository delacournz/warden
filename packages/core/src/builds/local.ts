import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { type AsyncResult, err, ok } from "@delacour/warden-types/result";
import { type Exec, type ExecResult, execError } from "../exec";
import { type GitFactsCache, readGitFacts } from "../git-facts";
import type { PodsDeps, PodsInstallOptions, PodsOutcome } from "../pods/pods.types";
import { podsInstall } from "../pods/pods-install";
import { wardenHome as resolveWardenHome } from "../store";
import type { Platform } from "../types";
import { readXcode } from "../xcode";
import { formatBuildIssues, readBuildIssues } from "../xcresult";
import { WARDEN_ANDROID_ABI_ENV } from "./android-abi";
import type { BuildConfiguration } from "./builds.defaults";
import {
	IOS_BUILD_RESULT_BUNDLE,
	LOCAL_BUILD_TIMEOUT_MS,
	PROBE_TIMEOUT_MS,
	WARDEN_PODS_CACHE_ENV,
} from "./builds.defaults";
import { compilerCacheEnv } from "./compiler-cache";
import type { Project } from "./config";
import { formatBuildFailure, parseBuildDiagnostics } from "./diagnostics";
import { type CacheKey, cacheKeySalter, computeCacheKey } from "./fingerprint";
import { combineKey, readFileOrUndefined } from "./js-inputs";
import type { BuildTarget } from "./kinds";
import { planPrebuiltRn } from "./prebuilt-rn";
import { readProjectSigning, type SigningKeystore } from "./signing-key";

const iosProducts = (configuration: BuildConfiguration, target: BuildTarget) =>
	join("Build", "Products", `${configuration}-${target === "device" ? "iphoneos" : "iphonesimulator"}`);

function children(dir: string): string[] {
	try {
		return readdirSync(dir).map((n) => join(dir, n));
	} catch {
		return [];
	}
}

function mtime(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
}

/** Recursively collect files ending in `ext` under `dir` (bounded depth). */
function findFiles(dir: string, ext: string, depth = 6): string[] {
	if (depth < 0) return [];
	return children(dir).flatMap((p) => {
		if (p.endsWith(ext)) return [p];
		try {
			return statSync(p).isDirectory() ? findFiles(p, ext, depth - 1) : [];
		} catch {
			return [];
		}
	});
}

/** Is `apk` a build of `configuration`? (`apk/release/…`, `apk/<flavor>/release/…`, `apk/fooRelease/…`) */
function isApkOf(apk: string, outputs: string, configuration: BuildConfiguration): boolean {
	const want = configuration.toLowerCase();
	return relative(outputs, dirname(apk))
		.split(sep)
		.some((segment) => segment.toLowerCase().endsWith(want));
}

/** An instrumentation / Detox test APK (`apk/androidTest/…`): never the app. */
function isTestApk(apk: string, outputs: string): boolean {
	return relative(outputs, dirname(apk)).split(sep).includes("androidTest");
}

/**
 * Candidate build outputs for `configuration`: iOS `.app`s in `<root>/ios/build/…/<Config>-iphonesimulator`
 * and every DerivedData project's `…/<Config>-iphonesimulator` (`-iphoneos` for a `device` target); Android `.apk`s under
 * `<root>/android/app/build/outputs/apk` whose variant directory is that configuration (never an
 * `androidTest` APK).
 */
export function artifactCandidates(
	root: string,
	platform: Platform,
	derivedData: string,
	configuration: BuildConfiguration = "Debug",
	target: BuildTarget = "simulator"
): string[] {
	if (platform === "android") {
		const outputs = join(root, "android", "app", "build", "outputs", "apk");
		return findFiles(outputs, ".apk").filter((apk) => isApkOf(apk, outputs, configuration) && !isTestApk(apk, outputs));
	}
	const products = iosProducts(configuration, target);
	const productDirs = [join(root, "ios", "build", products), ...children(derivedData).map((d) => join(d, products))];
	return productDirs.flatMap((d) => children(d).filter((p) => p.endsWith(".app")));
}

/** Every candidate's mtime, taken just before the build runs. */
export type ArtifactSnapshot = ReadonlyMap<string, number>;

export function snapshotArtifacts(
	root: string,
	platform: Platform,
	derivedData: string,
	configuration: BuildConfiguration = "Debug",
	target: BuildTarget = "simulator"
): ArtifactSnapshot {
	return new Map(artifactCandidates(root, platform, derivedData, configuration, target).map((p) => [p, mtime(p)]));
}

/**
 * `rebuilt`: new or rewritten during the build. `up-to-date`: the build left this project's only
 * matching output in place. `ambiguous`: it left several, so none can be told apart from a stale one.
 */
export type LocatedArtifact =
	| { kind: "rebuilt"; path: string }
	| { kind: "up-to-date"; path: string }
	| { kind: "ambiguous"; paths: string[] };

function real(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

function samePath(a: string, b: string): boolean {
	return a === b || real(a) === real(b);
}

function isInside(path: string, root: string): boolean {
	const rel = relative(real(root), real(path));
	return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep);
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Xcode records the workspace a DerivedData dir belongs to in its `info.plist` (`WorkspacePath`). */
function derivedDataWorkspace(projectDir: string): string | undefined {
	try {
		const plist = readFileSync(join(projectDir, "info.plist"), "utf8");
		const raw = /<key>WorkspacePath<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
		return raw?.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ENTITIES[name] ?? "");
	} catch {
		return undefined;
	}
}

/**
 * Is `artifact` this project's own output? Android apks and `ios/build` live under the root; a
 * DerivedData product only when its project dir's `WorkspacePath` sits in `<root>/ios` (never
 * another checkout or worktree of the same app, nested or not).
 */
function ownedBy(artifact: string, root: string, derivedData: string): boolean {
	if (isInside(artifact, root)) return true;
	const [projectDir] = relative(derivedData, artifact).split(sep);
	if (!projectDir || projectDir.startsWith("..")) return false;
	const workspace = derivedDataWorkspace(join(derivedData, projectDir));
	return workspace !== undefined && samePath(dirname(workspace), join(root, "ios"));
}

/**
 * The artifact a successful build produced, vs the `before` snapshot: the newest of this project's
 * candidates it created or rewrote; else, for an up-to-date build (Gradle / xcodebuild skipped every
 * task), this project's single unchanged candidate; else the newest rewritten candidate of unknown
 * owner (a workspace outside `<root>/ios`). `exclude`: candidates already ruled out (another bundle id).
 */
export function locateArtifact(
	root: string,
	platform: Platform,
	derivedData: string,
	before: ArtifactSnapshot,
	configuration: BuildConfiguration = "Debug",
	exclude: ReadonlySet<string> = new Set(),
	target: BuildTarget = "simulator"
): LocatedArtifact | undefined {
	const candidates = artifactCandidates(root, platform, derivedData, configuration, target)
		.filter((path) => !exclude.has(path))
		.map((path) => ({ path, at: mtime(path), owned: ownedBy(path, root, derivedData) }))
		.filter((c) => c.at > 0)
		.sort((a, b) => b.at - a.at);
	const changed = candidates.filter((c) => before.get(c.path) !== c.at);
	const ownChanged = changed.find((c) => c.owned);
	if (ownChanged) return { kind: "rebuilt", path: ownChanged.path };
	const kept = candidates.filter((c) => c.owned && before.get(c.path) === c.at);
	if (kept.length > 1) return { kind: "ambiguous", paths: kept.map((c) => c.path) };
	if (kept[0]) return { kind: "up-to-date", path: kept[0].path };
	return changed[0] ? { kind: "rebuilt", path: changed[0].path } : undefined;
}

export function derivedDataDir(env: Record<string, string | undefined>): string {
	return join(env.HOME ?? "~", "Library", "Developer", "Xcode", "DerivedData");
}

/** What `podsInstall` needs beyond the build's own exec / env / log; `install` is the seam tests replace. */
export type LocalPodsDeps = Omit<PodsDeps, "exec" | "env" | "log"> & {
	install?: (deps: PodsDeps, opts: PodsInstallOptions) => AsyncResult<PodsOutcome>;
};

export type LocalBuildDeps = {
	exec: Exec;
	project: Project;
	platform: Platform;
	hash: string;
	/** the native half of `hash` for a JS-aware project (lets a prebuild-moved native fingerprint be re-keyed) */
	native?: string;
	env: Record<string, string | undefined>;
	log: (line: string) => void;
	/** the build command's own output, line by line, while it runs (default: kept for the failure summary only) */
	output?: (line: string) => void;
	timeoutMs?: number;
	/** inject ccache / Xcode / Gradle caching env (default true); integrator: pass `project.build.cache !== false` */
	compilerCache?: boolean;
	/** warden home for the shared ccache (default: resolved from `env`) */
	wardenHome?: string;
	/** per-command memo of the git facts (default: a short-lived shared one) */
	git?: GitFactsCache;
	/** the native fingerprint the git-ignored (CNG) native dir was last prebuilt at; absent = never regenerate it */
	prebuildStamp?: PrebuildStamp;
	/** the machine-wide CocoaPods cache (iOS builds whose command runs `pod install`); absent = never used */
	pods?: LocalPodsDeps;
	/** log `still building <platform> (<elapsed>): <last output line>` every `everyMs` while the build runs; absent = silent */
	heartbeat?: BuildHeartbeat;
};

/** A local build's progress line on a timer, for a run whose build output nobody sees (`warden e2e`, CI). */
export type BuildHeartbeat = {
	everyMs: number;
	now: () => number;
	/** start the timer; returns its stop (default `setInterval`) */
	schedule?: (fn: () => void, ms: number) => () => void;
};

/** Where `runLocalBuild` records the native fingerprint a CNG `ios/` / `android/` was generated for. */
export type PrebuildStamp = { read: () => string | undefined; write: (native: string) => void };

/** What the build's caching env reads: a `runLocalBuild` dep set, or a caller that only wants the env (`warden pods install`). */
export type BuildEnvDeps = Pick<
	LocalBuildDeps,
	"exec" | "project" | "platform" | "env" | "compilerCache" | "wardenHome" | "git"
>;

async function probe(deps: Pick<LocalBuildDeps, "exec">, argv: string[], cwd?: string): Promise<string | undefined> {
	try {
		const res = await deps.exec(argv, { cwd, timeoutMs: PROBE_TIMEOUT_MS });
		return res.exitCode === 0 ? res.stdout.trim() : undefined;
	} catch {
		return undefined;
	}
}

/** The project's git toplevel from the facts the command already read; a failed read is no toplevel, never a failed build. */
async function gitToplevel(deps: Pick<LocalBuildDeps, "exec" | "project" | "git">): Promise<string | undefined> {
	try {
		return (await readGitFacts(deps.exec, deps.project.root, deps.git))?.toplevel;
	} catch {
		return undefined;
	}
}

/** Env that opts the iOS build into React Native's precompiled core (RN 0.81-0.83); independent of the compiler-cache switch. */
async function prebuiltRnEnv(
	deps: Pick<LocalBuildDeps, "platform" | "project" | "env">
): Promise<Record<string, string>> {
	const plan = await planPrebuiltRn({
		platform: deps.platform,
		projectRoot: deps.project.root,
		optOut: deps.project.prebuiltReactNative === false,
		env: deps.env,
		readFile: readFileOrUndefined,
	});
	return plan.env;
}

/**
 * The env a local build adds to the caller's: prebuilt React Native vars, then (unless `compilerCache: false`) ccache /
 * Xcode compilation cache / Gradle caching. Its `pod install` runs with it too, and `USE_CCACHE` / `RCT_*` are pods key
 * inputs, so `warden pods install` takes it from here: the same project gets the same pods key from either path.
 */
export async function localBuildEnv(deps: BuildEnvDeps): Promise<Record<string, string>> {
	const prebuilt = await prebuiltRnEnv(deps);
	if (deps.compilerCache === false) return prebuilt;
	const { platform } = deps;
	const gitTop = platform === "ios" ? await gitToplevel(deps) : undefined;
	const xcode = platform === "ios" ? await readXcode(deps.exec, deps.env) : undefined;
	const ccacheBinary =
		platform === "ios" ? deps.env.CCACHE_BINARY || (await probe(deps, ["which", "ccache"])) : undefined;
	return {
		...prebuilt,
		...compilerCacheEnv({
			platform,
			wardenHome: deps.wardenHome ?? resolveWardenHome(deps.env),
			gitTop: gitTop || undefined,
			xcodeMajor: xcode?.success ? xcode.data.major : undefined,
			ccacheBinary: ccacheBinary || undefined,
			...(xcode?.success ? { xcode: { version: xcode.data.version, build: xcode.data.build } } : {}),
			enabled: true,
			baseEnv: deps.env,
		}),
	};
}

/**
 * What a local build produced: the artifact, the project's key after the build when the build itself moved it (17-1),
 * and (Android) the keystore the APK was signed with, so repacks can keep its signer without the prebuild output.
 */
export type LocalBuild = { artifact: string; postKey?: string; signing?: SigningKeystore };

/** iOS: `app`'s `CFBundleIdentifier` against the project's (a UI test runner or another app is a mismatch). */
type BundleCheck = "match" | "mismatch" | "unknown";

async function bundleCheck(deps: LocalBuildDeps, app: string): Promise<BundleCheck> {
	const want = deps.project.bundleId.ios;
	if (deps.platform !== "ios" || !want) return "unknown";
	const id = await probe(deps, ["plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Info.plist")]);
	if (id === undefined || id === "") return "unknown";
	return id === want ? "match" : "mismatch";
}

/**
 * `located`, minus iOS outputs whose bundle id reads as another app's (a UI test runner): each mismatch
 * is excluded and the build's outputs located again.
 */
async function locateOwnApp(deps: LocalBuildDeps, derivedData: string, before: ArtifactSnapshot) {
	const { project, platform } = deps;
	const exclude = new Set<string>();
	for (;;) {
		const located = locateArtifact(
			project.root,
			platform,
			derivedData,
			before,
			project.buildConfiguration,
			exclude,
			project.target
		);
		if (located === undefined) return located;
		const paths = located.kind === "ambiguous" ? located.paths : [located.path];
		const checks = await Promise.all(paths.map((p) => bundleCheck(deps, p)));
		const mismatched = paths.filter((_, i) => checks[i] === "mismatch");
		if (mismatched.length === 0) return located;
		for (const p of mismatched) exclude.add(p);
	}
}

/** What the build may legitimately change: the native dir it creates on a fresh checkout. */
type BeforeBuild = { nativeDir: string; nativeDirExisted: boolean; status?: string };

/** `git status` of the whole checkout minus the platform's native dir (native-only projects' mid-build edit check). */
function statusArgv(platform: Platform): string[] {
	return ["git", "status", "--porcelain", "--", ":/", `:(exclude)${platform}`];
}

async function beforeBuild(deps: LocalBuildDeps): Promise<BeforeBuild> {
	const nativeDir = join(deps.project.root, deps.platform);
	const nativeDirExisted = existsSync(nativeDir);
	if (nativeDirExisted || deps.project.jsInputs !== undefined) return { nativeDir, nativeDirExisted };
	const status = await probeRaw(deps, statusArgv(deps.platform), deps.project.root);
	return { nativeDir, nativeDirExisted, ...(status !== undefined ? { status } : {}) };
}

async function probeRaw(deps: LocalBuildDeps, argv: string[], cwd: string): Promise<string | undefined> {
	try {
		const res = await deps.exec(argv, { cwd, timeoutMs: PROBE_TIMEOUT_MS });
		return res.exitCode === 0 ? res.stdout : undefined;
	} catch {
		return undefined;
	}
}

/**
 * May a build whose key moved from `deps.hash` to `after.key` be cached under `deps.hash`? Only when the
 * build created the native dir (expo prebuild on a fresh checkout: CNG output is a function of the
 * pre-build inputs) and nothing else moved: the JS half for a JS-aware project, else `git status`
 * outside the native dir. A native dir that was already there and still changed is a real native edit.
 */
async function prebuildMovedKey(deps: LocalBuildDeps, before: BeforeBuild, after: CacheKey): Promise<boolean> {
	if (before.nativeDirExisted || !existsSync(before.nativeDir)) return false;
	if (deps.project.jsInputs !== undefined) {
		if (deps.native === undefined || after.js === undefined) return false;
		// `deps.hash` carries the same salts as `after.key` (prebuilt RN, `abi:<abi>`): rebuild it with them
		const salted = await cacheKeySalter(deps.project, deps.platform, deps.env);
		return salted.success && salted.data(combineKey(deps.native, after.js)) === deps.hash;
	}
	if (before.status === undefined) return false;
	const now = await probeRaw(deps, statusArgv(deps.platform), deps.project.root);
	return now === before.status;
}

/** a build command that generates a missing native dir: `expo prebuild`, or `expo run:*` (it prebuilds when the dir is absent) */
const PREBUILDS = /\bexpo\s+(prebuild|run:)/;

/**
 * Remove a CNG native dir generated for another native fingerprint, so the build command prebuilds it again. A
 * stale `ios/` keeps its old Podfile and a `Podfile.lock` that matches `Pods/Manifest.lock`, so the default command
 * skips both prebuild and `pod install`, and the build links none of the new native modules (`Cannot find native
 * module`) under the new key. Only an Expo app whose native dir is git-ignored (generated output, never hand-edited)
 * and whose build command prebuilds; a dir with no stamp was generated outside warden, for an unknown fingerprint.
 */
async function dropStaleNativeDir(deps: LocalBuildDeps, native: string): Promise<void> {
	const { project, platform, prebuildStamp } = deps;
	if (prebuildStamp === undefined || project.framework !== "expo") return;
	const nativeDir = join(project.root, platform);
	if (!existsSync(nativeDir) || !PREBUILDS.test(project.build[platform])) return;
	const stamp = prebuildStamp.read();
	if (stamp === native) return;
	try {
		const ignored = await deps.exec(["git", "check-ignore", "-q", platform], {
			cwd: project.root,
			timeoutMs: PROBE_TIMEOUT_MS,
		});
		if (ignored.exitCode !== 0) return;
	} catch {
		return;
	}
	const was = stamp === undefined ? "an unknown native fingerprint" : `native fingerprint ${stamp}`;
	deps.log(`${platform}/ was prebuilt for ${was} (now ${native}): removing it so the build prebuilds it again`);
	rmSync(nativeDir, { recursive: true, force: true });
}

/** a build command that runs `pod install` itself (warden's defaults do, behind a `Manifest.lock` guard) */
const RUNS_POD_INSTALL = /\bpod\s+install\b/;

function podsLine(outcome: PodsOutcome): string {
	const secs = `${(outcome.ms / 1000).toFixed(1)}s`;
	switch (outcome.kind) {
		case "hit":
			return `pods: restored ${outcome.key} in ${secs}`;
		case "miss":
			return outcome.stored
				? `pods: installed + cached ${outcome.key} (${secs})`
				: `pods: installed ${outcome.key} (${secs}), not cached${outcome.storeError ? `: ${outcome.storeError}` : ""}`;
		case "up-to-date":
			return "pods: up to date";
		case "uncached":
			return `pods: not cached: ${outcome.reason}`;
	}
}

/**
 * iOS: restore (or install and snapshot) the Pods sandbox from the shared cache before the build command, so its own
 * `pod install` guard finds `Podfile.lock == Pods/Manifest.lock` and does nothing. Never fails the build: an error or
 * throw is a warning, and the command's guard runs a real `pod install`.
 *
 * It runs with the build's compiler-cache env (`caching`): React Native wires `ccache-clang.sh` into the Pods project
 * only when `pod install` sees `USE_CCACHE=1`, and the command's own `pod install` is skipped once the lockfiles match,
 * so without it every compile is plain clang. `USE_CCACHE` is a pods key input, so an entry installed without it misses.
 */
async function preparePods(deps: LocalBuildDeps, caching: Record<string, string>): Promise<void> {
	const { pods, project, platform } = deps;
	if (!pods || platform !== "ios" || deps.env[WARDEN_PODS_CACHE_ENV] === "0") return;
	if (!RUNS_POD_INSTALL.test(project.build[platform])) return;
	if (project.podsCache === false) {
		deps.log("pods: cache off (ios.pods.cache: false); the build installs pods itself");
		return;
	}
	const { install = podsInstall, ...rest } = pods;
	try {
		const res = await install(
			{ ...rest, exec: deps.exec, env: { ...deps.env, ...caching }, log: deps.log },
			{
				projectRoot: project.root,
				framework: project.framework === "expo" ? "expo" : "react-native",
				...(project.prebuiltReactNative === false ? { prebuiltReactNative: false as const } : {}),
				...(project.podsEnv !== undefined ? { env: project.podsEnv } : {}),
			}
		);
		deps.log(res.success ? podsLine(res.data) : `pods: cache skipped (${res.error}); the build installs pods itself`);
	} catch (e) {
		deps.log(`pods: cache skipped (${e instanceof Error ? e.message : String(e)}); the build installs pods itself`);
	}
}

/** `setInterval`, unref'd so a stuck timer never keeps the process alive. */
function intervalTimer(fn: () => void, ms: number): () => void {
	const id = setInterval(fn, ms);
	id.unref?.();
	return () => clearInterval(id);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colour codes from build output
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const HEARTBEAT_LINE_MAX = 160;

/** `125_000` → `2m 5s`; under a minute `42s`. */
export function formatElapsed(ms: number): string {
	const total = Math.floor(ms / 1000);
	const minutes = Math.floor(total / 60);
	return minutes > 0 ? `${minutes}m ${total % 60}s` : `${total}s`;
}

/**
 * Track the build's last non-blank output line and, with `deps.heartbeat`, log how long it has run every tick. Returns
 * the line sink for `exec`'s `onLine` (also forwarded to `deps.output`) and the timer's stop.
 */
function startHeartbeat(deps: LocalBuildDeps): { onLine: (line: string) => void; stop: () => void } {
	let last: string | undefined;
	const onLine = (line: string) => {
		const clean = line.replace(ANSI, "").trim();
		if (clean) last = clean.length > HEARTBEAT_LINE_MAX ? `${clean.slice(0, HEARTBEAT_LINE_MAX - 1)}…` : clean;
		deps.output?.(line);
	};
	const beat = deps.heartbeat;
	if (!beat) return { onLine, stop: () => {} };
	const started = beat.now();
	const stop = (beat.schedule ?? intervalTimer)(() => {
		const elapsed = formatElapsed(beat.now() - started);
		deps.log(`still building ${deps.platform} (${elapsed})${last ? `: ${last}` : ""}`);
	}, beat.everyMs);
	return { onLine, stop };
}

/** The whole output of a build (failed: for the errors the summary cannot show; green: for CI's log group); best effort. */
function keepBuildLog(deps: LocalBuildDeps, res: ExecResult): string | undefined {
	const path = join(
		deps.wardenHome ?? resolveWardenHome(deps.env),
		"logs",
		`build-${deps.platform}-${deps.hash.slice(0, 12)}.log`
	);
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${res.stdout}${res.stderr ? `\n${res.stderr}` : ""}`);
		return path;
	} catch {
		return undefined;
	}
}

/** Raw `xcodebuild` output `expo run:ios` leaves in the project (`.expo/xcodebuild.log`), when its own formatting hid the errors. */
function expoBuildLog(root: string): string {
	try {
		return readFileSync(join(root, ".expo", "xcodebuild.log"), "utf8");
	} catch {
		return "";
	}
}

/** The result bundle of warden's own xcodebuild (`iosXcodebuild`: device and simulator builds), when this build wrote it: one older than the build is stale. */
function freshResultBundle(root: string, startedAt: number): string | undefined {
	const path = join(root, "ios", IOS_BUILD_RESULT_BUNDLE);
	try {
		return statSync(path).mtimeMs >= startedAt - 2_000 ? path : undefined;
	} catch {
		return undefined;
	}
}

/** `N errors: file:line: msg … — result bundle: path`, from the result bundle this build wrote; undefined without one. */
async function resultBundleFailure(deps: LocalBuildDeps, startedAt: number): Promise<string | undefined> {
	const bundle = freshResultBundle(deps.project.root, startedAt);
	if (bundle === undefined) return undefined;
	const issues = await readBuildIssues(bundle, deps.exec);
	const summary = issues === null ? undefined : formatBuildIssues(issues);
	return summary === undefined ? undefined : `${summary} — result bundle: ${bundle}`;
}

/**
 * Why the build command failed. iOS: the compiler/linker errors with file:line (from the result bundle warden's own xcodebuild
 * writes, else parsed from the output or expo's raw `xcodebuild.log`) and where the full log is kept; otherwise the
 * last lines, as before.
 */
async function describeBuildFailure(
	deps: LocalBuildDeps,
	argv: string[],
	res: ExecResult,
	startedAt: number
): Promise<string> {
	const logPath = keepBuildLog(deps, res);
	if (deps.platform !== "ios") return `${execError(argv, res)}${logPath ? ` — full log: ${logPath}` : ""}`;
	const fromBundle = await resultBundleFailure(deps, startedAt);
	if (fromBundle !== undefined)
		return `exited ${res.exitCode}, ${fromBundle}${logPath ? ` — full log: ${logPath}` : ""}`;
	const output = `${res.stdout}\n${res.stderr}`;
	let diagnostics = parseBuildDiagnostics(output);
	if (diagnostics.length === 0) diagnostics = parseBuildDiagnostics(expoBuildLog(deps.project.root));
	const summary = formatBuildFailure(diagnostics, logPath);
	return summary
		? `exited ${res.exitCode}, ${summary}`
		: `${execError(argv, res)}${logPath ? ` — full log: ${logPath}` : ""}`;
}

/** The keystore an Android build was signed with (undefined elsewhere, or when none can be read). */
function androidSigning(deps: LocalBuildDeps): SigningKeystore | undefined {
	return deps.platform === "android"
		? readProjectSigning(deps.project.root, deps.project.buildConfiguration)
		: undefined;
}

/**
 * Run `build.<platform>` in the project root, locate the produced `.app`/`.apk`, and verify the
 * project's cache key (native fingerprint, plus the JS sources for a JS-aware project) still equals
 * `hash` (a build that changed native inputs — or a source tree edited mid-build — must not be cached
 * under the old hash). The one accepted move: a fresh checkout's prebuild created the native dir
 * (`postKey`, see `prebuildMovedKey`).
 */
/**
 * `WARDEN_ANDROID_ABI` from the caller's env for an Android build: the exec merges only `process.env`, and a host's
 * ABI (`app ensure --lease`, `dev --host`) is set on the caller's env, not on warden's own.
 */
function abiEnv(deps: Pick<LocalBuildDeps, "platform" | "env">): Record<string, string> {
	const abi = deps.env[WARDEN_ANDROID_ABI_ENV];
	return deps.platform === "android" && abi !== undefined && abi !== "" ? { [WARDEN_ANDROID_ABI_ENV]: abi } : {};
}

export async function runLocalBuild(deps: LocalBuildDeps): AsyncResult<LocalBuild> {
	const { project, platform } = deps;
	const command = project.build[platform];
	const derivedData = derivedDataDir(deps.env);
	const snapshot = snapshotArtifacts(project.root, platform, derivedData, project.buildConfiguration, project.target);
	await dropStaleNativeDir(deps, deps.native ?? deps.hash);
	// before the pods restore: a CNG hit creates ios/, which `prebuildMovedKey` must still read as the build's own prebuild
	const before = await beforeBuild(deps);
	const caching = await localBuildEnv(deps);
	await preparePods(deps, caching);
	deps.log(`building ${platform} locally: ${command} (in ${project.root})`);
	const argv = ["sh", "-c", command];
	const progress = startHeartbeat(deps);
	let res: ExecResult;
	const startedAt = Date.now();
	try {
		res = await deps.exec(argv, {
			cwd: project.root,
			env: { ...caching, ...abiEnv(deps), ...project.buildEnv, EXPO_NO_TELEMETRY: "1" },
			timeoutMs: deps.timeoutMs ?? LOCAL_BUILD_TIMEOUT_MS,
			onLine: progress.onLine,
		});
	} finally {
		progress.stop();
	}
	if (res.exitCode !== 0) return err(`local build failed: ${await describeBuildFailure(deps, argv, res, startedAt)}`);
	keepBuildLog(deps, res);
	const after = await computeCacheKey(deps.exec, project, platform, undefined, undefined, deps.env);
	if (!after.success) return after;
	const moved = after.data.key !== deps.hash;
	if (moved && !(await prebuildMovedKey(deps, before, after.data))) {
		return err(`fingerprint changed during the build (${deps.hash} → ${after.data.key}); not caching`);
	}
	const located = await locateOwnApp(deps, derivedData, snapshot);
	const kind = `${project.buildConfiguration} ${platform === "ios" ? ".app" : ".apk"}`;
	if (located?.kind === "ambiguous") {
		return err(
			`local build was up to date but left ${located.paths.length} ${kind}s, any of which could be stale: ${located.paths.join(", ")}; delete the ones this build should not produce and retry`
		);
	}
	if (!located || !existsSync(located.path)) {
		return err(`local build succeeded but no ${kind} was found (DerivedData / android/app/build/outputs)`);
	}
	const artifact = located.path;
	deps.prebuildStamp?.write(after.data.native);
	if (located.kind === "up-to-date") deps.log(`build was up to date; reusing ${artifact}`);
	if (moved)
		deps.log(`the build created ${platform}/ (prebuild): caching under ${deps.hash}, aliased as ${after.data.key}`);
	const signing = androidSigning(deps);
	return ok({ artifact, ...(moved ? { postKey: after.data.key } : {}), ...(signing ? { signing } : {}) });
}
