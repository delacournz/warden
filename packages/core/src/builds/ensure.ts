import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type AsyncResult, err, ok } from "@delacour/warden-types/result";
import type { Exec } from "../exec";
import { type GitFactsCache, readGitFacts } from "../git-facts";
import type { PidAlive } from "../liveness";
import type { Store } from "../store";
import type { Owner, Platform } from "../types";
import { readExpoConfig } from "./app-config";
import type { InstallMode } from "./app-option.schema";
import { BUILD_HEARTBEAT_MS } from "./builds.defaults";
import {
	adoptKindDir,
	aliasBuild,
	type BuildSource,
	buildKindOfKey,
	buildsRoot,
	cachedBuild,
	findLegacyArtifact,
	getBuild,
	getInstall,
	type KindKey,
	kindDir,
	kindHash,
	recordInstall,
	storeArtifact,
} from "./cache";
import {
	appStart,
	bundleIdFor,
	checkBundleIdFlag,
	dynamicAppConfigDir,
	type EasSettings,
	loadProject,
	type Project,
} from "./config";
import { type Download, resolveFromEas } from "./eas";
import { computeCacheKey } from "./fingerprint";
import {
	appMatchesArtifact,
	executableStamp,
	type FileDigest,
	type FileSize,
	type FileStamp,
	installAndProbe,
	isPhoneIos,
	nodeResetFs,
	probeApp,
	type ResetFs,
	resetAppData,
	resetSimKeychain,
	uninstallApp,
} from "./install";
import { type DeviceIo, phoneAppMatches } from "./install-device";
import { type DeviceTarget, kindlessIsDev, projectForKind } from "./kinds";
import { liveLogTail, openLiveLog } from "./live-log";
import { type BuildHeartbeat, type PrebuildStamp, runLocalBuild } from "./local";
import { type BuildLockDeps, buildLockKey, buildTreeLockKey, withBuildLock } from "./lock";
import { overlayDirUnlessRepoConfig } from "./overlay";
import { readProjectKey } from "./project-key";
import { type AppPhase, type BuildStepOutcome, type EnsureResult, type ResolveSteps, resolveApp } from "./resolve";
import { cacheSigning } from "./signing-key";

/** Cache `profile` for builds with no EAS profile (local / imported only). */
export const LOCAL_PROFILE = "local";

export type ProjectContext = {
	project: Project;
	projectKey: string;
	/** set when a dynamic `app.config.*` was resolved through `expo config`: the slug and scheme it reported */
	appConfig?: { slug?: string; scheme?: string };
};

export type ProjectContextInput = {
	exec: Exec;
	env: Record<string, string | undefined>;
	/** `--project` dir or cwd */
	start: string;
	name?: string;
	bundleId?: Project["bundleId"];
	/** `projects[].variants.<name>` */
	variant?: string;
	/** a missing variant falls back to the project's own settings */
	variantOptional?: boolean;
	/** per-command memo of the git facts (default: a short-lived shared one) */
	git?: GitFactsCache;
	/**
	 * The directory the command was run in. Outside a git checkout the lookup from a `start` below it (a configured
	 * project's root, an app picked under it) goes up to this directory and no further; without it, or for a `start`
	 * elsewhere, only `start` is read.
	 */
	cwd?: string;
};

/** Where the upward search ends: the checkout's root, else the command's directory when `start` is inside it. */
function searchTop(input: ProjectContextInput, toplevel: string | undefined): string | undefined {
	if (toplevel !== undefined || input.cwd === undefined) return toplevel;
	const rel = relative(resolve(input.cwd), resolve(input.start));
	return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? undefined : resolve(input.cwd);
}

/** The `loadProject` options for a `projectContext` call. */
function loadOptions(
	input: ProjectContextInput,
	start: string,
	stopAt: string | undefined,
	overlay: string | undefined
) {
	return {
		start,
		env: input.env,
		...(stopAt ? { stopAt } : {}),
		...(overlay ? { overlayDir: overlay } : {}),
		...(input.name !== undefined ? { name: input.name } : {}),
		...(input.bundleId ? { bundleId: input.bundleId } : {}),
		...(input.variant !== undefined ? { variant: input.variant } : {}),
		...(input.variantOptional ? { variantOptional: true } : {}),
	};
}

/** `loadProject`; when it fails on a dynamic app config, ask Expo once and detect again with its answer. */
async function loadWithExpoFallback(
	input: ProjectContextInput,
	load: ReturnType<typeof loadOptions>,
	start: string,
	stopAt: string | undefined,
	overlay: string | undefined
): AsyncResult<{ project: Project; appConfig: ProjectContext["appConfig"] }> {
	const first = loadProject(load);
	if (first.success) return ok({ project: first.data, appConfig: undefined });
	const dynamicDir = dynamicAppConfigDir(start, stopAt, input.bundleId, overlay);
	if (dynamicDir === undefined) return first;
	// the app's config is code: only Expo can resolve it, so ask Expo once and detect again with its answer
	const read = await readExpoConfig(input.exec, dynamicDir);
	if (!read.success) return err(`${first.error}; ${read.error}`);
	const appConfig = {
		...(read.data.slug ? { slug: read.data.slug } : {}),
		...(read.data.scheme ? { scheme: read.data.scheme } : {}),
	};
	const second = loadProject({
		...load,
		bundleId: { ...read.data.bundleId, ...input.bundleId },
		...(read.data.slug ? { appName: read.data.slug } : {}),
	});
	if (!second.success) return second;
	return ok({ project: second.data, appConfig });
}

/** Load the project for `start` (bounded by its git toplevel) and compute its project key. */
export async function projectContext(input: ProjectContextInput): AsyncResult<ProjectContext> {
	const flag = checkBundleIdFlag(input.bundleId);
	if (!flag.success) return flag;
	const facts = await readGitFacts(input.exec, input.start, input.git);
	const stopAt = searchTop(input, facts?.toplevel);
	const overlay = await overlayDirUnlessRepoConfig(input.exec, input.start, stopAt, input.env, input.git);
	// a monorepo root with one app below it: look the project up from that app
	const start = appStart(input.start, stopAt, overlay);
	const load = loadOptions(input, start, stopAt, overlay);
	const loaded = await loadWithExpoFallback(input, load, start, stopAt, overlay);
	if (!loaded.success) return loaded;
	const { project, appConfig } = loaded.data;
	const key = await readProjectKey(input.exec, project.root, input.git);
	if (!key.success) return key;
	return ok({ project, projectKey: key.data, ...(appConfig ? { appConfig } : {}) });
}

export type EnsureInput = ProjectContext & {
	store: Store;
	exec: Exec;
	env: Record<string, string | undefined>;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
	log: (line: string) => void;
	/** a local build's own output, line by line, while it runs (`LocalBuildDeps.output`) */
	buildOutput?: (line: string) => void;
	/** the timer of the progress heartbeat a local build logs when `buildOutput` is unset (default `setInterval`) */
	heartbeatSchedule?: BuildHeartbeat["schedule"];
	pidAlive: PidAlive;
	/** owner + pid of the build lock */
	owner: Owner;
	pid: number;
	platform: Platform;
	/** cache / install key */
	hash: string;
	/** the `@expo/fingerprint` hash EAS indexes by, when it differs from `hash` (default `hash`) */
	native?: string;
	/** udid / serial to install onto; absent = resolve the artifact only */
	deviceId?: string;
	/** the device is a real phone: Android installs check the APK's ABIs against it first */
	physical?: boolean;
	/** false = `--no-eas` */
	eas: boolean;
	/** false = `--no-build` */
	build: boolean;
	/** the OS this runs on (`ctx.os ?? process.platform` from the CLI); absent = no OS gating. iOS builds only on darwin */
	os?: NodeJS.Platform;
	/** `--install-mode`: reset the installed app first (`clean`: fresh data, `reinstall`: uninstall + install) */
	installMode?: InstallMode;
	/** `--reset-keychain`: also reset the iOS sim keychain (needs `installMode`) */
	resetKeychain?: boolean;
	/** filesystem for `installMode: "clean"`'s data wipe (default node:fs) */
	resetFs?: ResetFs;
	/** the temp files of `devicectl` calls on a physical iPhone (default node:fs) */
	deviceIo?: DeviceIo;
	/** file sizes for the installed-app identity check (default node:fs) */
	fileSize?: FileSize;
	/** `ino:mtime` of the installed executable, recorded at install to skip that check (default node:fs) */
	fileStamp?: FileStamp;
	/** sha256 of the cached apk for the Android installed-app identity check (default node:fs) */
	fileDigest?: FileDigest;
	download?: Download;
	easPollMs?: number;
	lockPollMs?: number;
	/** per-command memo of the git facts, shared with `projectContext` (default: a short-lived shared one) */
	git?: GitFactsCache;
	/** progress for a spinner: fetching / waiting / building / installing / ready (`AppPhase`) */
	onPhase?: (phase: AppPhase) => void;
	/**
	 * set by `ensureKindBuild`: the build goes into its kind dir and a local build is verified against `buildKey`.
	 * `kindless`: the kind-less cache key that names the same build (`kindlessIsDev`), read as an alias of this one.
	 */
	kind?: { key: KindBuildKey; buildKey: string; kindless?: string };
};

/** The kind builds `ensureKindBuild` makes: a repack is made from a base by the repack engine, never built. */
export type KindBuildKey = Exclude<KindKey, { kind: "simulator-repack" }>;

/**
 * HEAD's sha when the working tree is clean. A JS-aware key covers JS the EAS fingerprint doesn't, so
 * EAS can only be trusted for a build of the exact commit being tested — dirty tree, no EAS.
 */
async function cleanHead(exec: Exec, cwd: string): AsyncResult<string> {
	const status = await exec(["git", "status", "--porcelain"], { cwd });
	if (status.exitCode !== 0) return err("EAS skipped: not a git checkout");
	if (status.stdout.trim() !== "") return err("EAS skipped: working tree is not clean (JS-aware key)");
	const head = await exec(["git", "rev-parse", "HEAD"], { cwd });
	const sha = head.stdout.trim();
	return head.exitCode === 0 && sha ? ok(sha) : err("EAS skipped: could not read HEAD");
}

/** Cache `profile`: the EAS profile (or `local`), `:<variant>` / `:<kind>` when the project was resolved with one. */
function profileOf(project: Project): string {
	const profile = project.eas?.profile ?? LOCAL_PROFILE;
	if (project.variant !== undefined) return `${profile}:${project.variant}`;
	return project.kind === undefined ? profile : `${profile}:${project.kind}`;
}

/**
 * The cache key a prebuild re-key (17-1) gives a kind build. `dev` and the simulator base are keyed by the build key
 * itself, so the re-keyed build is the same kind of build at `postKey`; a `release` key mixes in the JS and cannot be
 * rebuilt from `postKey` alone (no alias: the next run misses once and builds again).
 */
function postKindHash(key: KindBuildKey, postKey: string): string | undefined {
	if (key.kind === "release") return undefined;
	if (key.kind === "dev")
		return kindHash({ kind: "dev", nativeFp: postKey, ...(key.device ? { device: key.device } : {}) });
	return kindHash({ kind: key.kind, nativeFp: postKey });
}

/** The store's record of the native fingerprint `<root>/<platform>` was last prebuilt for (a CNG dir is per checkout). */
export function prebuildStamp(store: Store, root: string, platform: Platform): PrebuildStamp {
	const key = `prebuild:${platform}:${join(root, platform)}`;
	return { read: () => store.getMeta(key), write: (native) => store.setMeta(key, native) };
}

type CacheFn = (path: string, source: BuildSource, move: boolean) => ReturnType<typeof storeArtifact>;

/** The EAS step: JS-aware projects look builds up by (clean) HEAD commit, the rest by fingerprint hash. */
function easStep(input: EnsureInput, eas: EasSettings, cache: CacheFn): NonNullable<ResolveSteps["eas"]> {
	const { project, platform } = input;
	const hash = input.native ?? input.hash;
	return async () => {
		const head = project.jsInputs === undefined ? undefined : await cleanHead(input.exec, project.root);
		if (head && !head.success) return ok({ kind: "miss", reason: head.error });
		input.onPhase?.({ phase: "fetching", source: "eas" });
		const outcome = await resolveFromEas({
			exec: input.exec,
			cwd: project.root,
			platform,
			hash,
			...(head ? { commit: head.data } : {}),
			eas,
			now: input.now,
			sleep: input.sleep,
			log: input.log,
			...(input.download ? { download: input.download } : {}),
			...(input.easPollMs !== undefined ? { pollMs: input.easPollMs } : {}),
		});
		if (outcome.kind === "miss") return ok(outcome);
		const stored = await cache(outcome.path, "eas", true);
		return stored.success ? ok({ kind: "hit", path: stored.data.path }) : stored;
	};
}

/** A prebuild re-key (17-1): alias the build under the post-build key and report it, when there is one to alias. */
function aliasPostKey(
	input: EnsureInput,
	stored: Parameters<typeof aliasBuild>[1],
	postKey: string | undefined,
	onPostKey: (postKey: string) => void
): void {
	if (postKey === undefined) return;
	const aliasHash = input.kind ? postKindHash(input.kind.key, postKey) : postKey;
	if (aliasHash === undefined) return;
	aliasBuild(input.store, stored, aliasHash, input.now());
	onPostKey(aliasHash);
}

/** The checkout as one path, so two spellings of it (a symlinked worktree) share its tree lock. */
function realRoot(root: string): string {
	try {
		return realpathSync(root);
	} catch {
		return root;
	}
}

/**
 * Hold build lock `key` for `fn`. While another warden holds it: report `waiting` once and mirror its build output
 * (its live log) into this run's `buildOutput`, then drain the rest once the lock is ours, so a waiter shows the build
 * as if it ran it.
 */
function lockFollowing<T>(
	input: EnsureInput,
	key: string,
	fn: () => AsyncResult<T>,
	waitLine?: (holder: string) => string
): AsyncResult<T> {
	const tail = input.buildOutput ? liveLogTail(input.store, key, input.buildOutput) : undefined;
	let waited = false;
	const deps: BuildLockDeps = {
		store: input.store,
		owner: input.owner,
		pid: input.pid,
		now: input.now,
		pidAlive: input.pidAlive,
		sleep: input.sleep,
		log: input.log,
		...(input.lockPollMs !== undefined ? { pollMs: input.lockPollMs } : {}),
		...(waitLine ? { waitLine } : {}),
		onWait: () => {
			if (!waited) input.onPhase?.({ phase: "waiting" });
			waited = true;
			tail?.poll();
		},
	};
	return withBuildLock(deps, key, () => {
		if (waited) tail?.drain();
		return fn();
	});
}

/**
 * Under the checkout's tree lock, before building: the build another warden made here while this one waited. Its own
 * key may be cached by now; else the checkout is fingerprinted again (this run's key may have been read off a
 * half-written prebuild), and a build cached under that key is used (installed under it). A checkout that moved to a
 * key nothing is cached under is an error: building it would be verified against the wrong key.
 */
async function builtMeanwhile(
	input: EnsureInput,
	onPostKey: (postKey: string) => void
): AsyncResult<BuildStepOutcome | undefined> {
	const { store, projectKey, platform, hash } = input;
	const mine = cachedBuild(store, projectKey, platform, hash, input.now());
	if (mine) return ok({ kind: "cached", path: mine.path });
	const verified = input.kind?.buildKey ?? hash;
	const now = await computeCacheKey(input.exec, input.project, platform, undefined, undefined, input.env);
	if (!now.success) return now;
	if (now.data.key === verified) return ok(undefined);
	const movedHash = input.kind ? postKindHash(input.kind.key, now.data.key) : now.data.key;
	const theirs = movedHash === undefined ? undefined : cachedBuild(store, projectKey, platform, movedHash, input.now());
	if (movedHash !== undefined && theirs) {
		input.log(`the checkout was built meanwhile (now ${now.data.key}): using that build`);
		onPostKey(movedHash);
		return ok({ kind: "cached", path: theirs.path });
	}
	return err(
		`the ${platform} checkout changed since it was fingerprinted (${verified} → ${now.data.key}): another build or an edit; run again`
	);
}

/** The progress heartbeat of a local build whose output this run does not show (`warden e2e`, CI). */
function heartbeatFor(input: EnsureInput): BuildHeartbeat {
	return {
		everyMs: BUILD_HEARTBEAT_MS,
		now: input.now,
		...(input.heartbeatSchedule ? { schedule: input.heartbeatSchedule } : {}),
	};
}

/** Run the local build (under the tree lock), its output mirrored to a live log under `liveKeys`; cache it, alias a re-key. */
async function buildHere(
	input: EnsureInput,
	cache: CacheFn,
	onPostKey: (postKey: string) => void,
	liveKeys: string[]
): AsyncResult<BuildStepOutcome> {
	const { project, platform } = input;
	const hash = input.kind?.buildKey ?? input.hash;
	input.onPhase?.({ phase: "building", platform, hash });
	input.log(
		`no cached ${platform} build for ${hash}: building it from source (a cold native build takes minutes locally, ~15-20 min on a small CI runner)`
	);
	const live = openLiveLog(input, liveKeys);
	const output = (line: string) => {
		live.write(line);
		input.buildOutput?.(line);
	};
	let built: Awaited<ReturnType<typeof runLocalBuild>>;
	try {
		built = await runLocalBuild({
			exec: input.exec,
			project,
			platform,
			hash,
			...(input.native !== undefined ? { native: input.native } : {}),
			env: input.env,
			log: input.log,
			output,
			...(input.buildOutput ? {} : { heartbeat: heartbeatFor(input) }),
			...(project.compilerCache === false ? { compilerCache: false } : {}),
			...(input.git ? { git: input.git } : {}),
			prebuildStamp: prebuildStamp(input.store, project.root, platform),
			pods: {
				store: input.store,
				now: input.now,
				pid: input.pid,
				pidAlive: input.pidAlive,
				sleep: input.sleep,
				owner: input.owner,
			},
		});
	} finally {
		live.close();
	}
	if (!built.success) return built;
	const stored = await cache(built.data.artifact, "build", false);
	if (!stored.success) return stored;
	if (built.data.signing) cacheSigning(dirname(stored.data.path), built.data.signing);
	aliasPostKey(input, stored.data, built.data.postKey, onPostKey);
	return ok({ kind: "built", path: stored.data.path });
}

/** The miss reason when an iOS build is asked for off macOS: what works instead. */
export const IOS_BUILD_NEEDS_MAC = "local iOS build needs macOS: get the build from EAS, or build it on a Mac";

/** Xcode, CocoaPods, `plutil` and `codesign` are macOS-only: an iOS build (or repack) can run only on darwin. */
export function canBuildLocally(platform: Platform, os: NodeJS.Platform | undefined): boolean {
	return platform !== "ios" || os === undefined || os === "darwin";
}

/**
 * The local build step, cached under the requested key: every fresh checkout (and this session's other
 * devices) computes it. A prebuild re-key (17-1) also aliases the post-build key and reports it. One build per
 * checkout at a time (the tree lock): a second warden waits, mirroring the build's output, then takes its result.
 */
function buildStep(
	input: EnsureInput,
	cache: CacheFn,
	onPostKey: (postKey: string) => void
): NonNullable<ResolveSteps["build"]> {
	const { project, platform } = input;
	const treeKey = buildTreeLockKey(realRoot(project.root), platform);
	const fpKey = buildLockKey(input.projectKey, platform, input.hash);
	const waitLine = (holder: string) => `another warden (${holder}) is building in ${project.root} — waiting`;
	const run = async (): AsyncResult<BuildStepOutcome> => {
		const meanwhile = await builtMeanwhile(input, onPostKey);
		if (!meanwhile.success) return meanwhile;
		return meanwhile.data ? ok(meanwhile.data) : buildHere(input, cache, onPostKey, [treeKey, fpKey]);
	};
	return () => lockFollowing(input, treeKey, run, waitLine);
}

/**
 * A dev build cached under its kind-less key (before `warden dev` and `--kind dev` shared one key): aliased under the
 * kind hash, so the cache, the build lock and an install recorded at the old key all name it.
 */
function adoptKindless(input: EnsureInput): void {
	const kindless = input.kind?.kindless;
	if (kindless === undefined) return;
	const { store, projectKey, platform, hash } = input;
	if (cachedBuild(store, projectKey, platform, hash, input.now())) return;
	const plain = cachedBuild(store, projectKey, platform, kindless, input.now());
	if (plain === undefined || (plain.kind !== undefined && plain.kind !== "legacy")) return;
	if (aliasBuild(store, { ...plain, kind: "dev" }, hash, input.now())) {
		input.log(`using the dev build cached under ${kindless}`);
	}
}

/** A kind build whose files a CI cache restored without their row: registered, so the cache step finds it. */
function adoptRestored(input: EnsureInput): void {
	if (input.kind === undefined) return;
	const adopted = adoptKindDir(input.store, {
		env: input.env,
		projectKey: input.projectKey,
		platform: input.platform,
		profile: profileOf(input.project),
		key: input.kind.key,
		now: input.now(),
	});
	if (adopted) input.log(`using the ${adopted.kind ?? "cached"} build restored at ${adopted.path}`);
}

/** Wire the real effects (sqlite cache, simctl/adb, eas-cli, local build) into `resolveApp`. */
export async function ensureApp(input: EnsureInput): AsyncResult<EnsureResult> {
	const { store, env, project, projectKey, platform, hash } = input;
	adoptKindless(input);
	adoptRestored(input);
	const layout = input.kind && {
		dir: kindDir(env, projectKey, platform, input.kind.key),
		kind:
			input.kind.key.kind === "release"
				? { kind: "release" as const, jsKey: input.kind.key.jsKey }
				: input.kind.key.kind,
	};
	const cache = (path: string, source: BuildSource, move: boolean) =>
		storeArtifact({
			store,
			env,
			projectKey,
			platform,
			profile: profileOf(project),
			hash,
			artifact: path,
			source,
			move,
			...(layout ? { layout } : {}),
			now: input.now(),
		});

	/** the key later runs in this checkout compute: the post-prebuild key once this call's build re-keyed (17-1) */
	let installKey = hash;
	/** an install at `recorded` is this build when both keys name the same cached files (an alias) */
	const installedAt = (recorded: string | undefined) => {
		if (recorded === undefined || recorded === hash) return recorded;
		const mine = getBuild(store, projectKey, platform, hash)?.path;
		return mine !== undefined && getBuild(store, projectKey, platform, recorded)?.path === mine ? hash : recorded;
	};

	const steps: ResolveSteps = {
		hash,
		flightKey: `${buildsRoot(env)}|${buildLockKey(projectKey, platform, hash)}`,
		...(input.installMode !== undefined ? { installMode: input.installMode } : {}),
		log: input.log,
		...(input.onPhase ? { onPhase: input.onPhase } : {}),
		cached: () => cachedBuild(store, projectKey, platform, hash, input.now())?.path,
		legacy: async () => {
			if (input.kind && input.kind.kindless === undefined) return ok(undefined);
			const found = findLegacyArtifact(project.cacheDirs, platform, input.kind?.kindless ?? hash);
			if (!found) return ok(undefined);
			const stored = await cache(found, "legacy", false);
			return stored.success ? ok(stored.data.path) : stored;
		},
		lock: (fn) => lockFollowing(input, buildLockKey(projectKey, platform, hash), fn),
	};

	const easSettings = project.eas;
	// an EAS build is a dev or release build: it can never be the simulator base, whose point is carrying no JS bundle,
	// nor a build signed for a phone (EAS builds are signed by EAS)
	const easApplies = input.kind?.key.kind !== "simulator-base" && !deviceOf(input.kind?.key);
	if (input.eas && easSettings && easApplies) steps.eas = easStep(input, easSettings, cache);
	if (input.build && !canBuildLocally(platform, input.os)) {
		steps.buildSkipped = IOS_BUILD_NEEDS_MAC;
	} else if (input.build) {
		steps.build = buildStep(input, cache, (postKey) => {
			installKey = postKey;
		});
	}

	const deviceId = input.deviceId;
	if (deviceId !== undefined) {
		const bundleId = bundleIdFor(project, platform);
		if (!bundleId.success) return bundleId;
		steps.device = deviceStep(input, deviceId, bundleId.data, installedAt, () => installKey);
	}
	return resolveApp(steps);
}

/** The install-side steps of `resolveApp` for one device: probe, match the cached build, uninstall / reset, install. */
function deviceStep(
	input: EnsureInput,
	deviceId: string,
	bundleId: string,
	installedAt: (recorded: string | undefined) => string | undefined,
	installKey: () => string
): NonNullable<ResolveSteps["device"]> {
	const { store, env, platform } = input;
	const target = { platform, deviceId, ...(input.physical === true ? { physical: true } : {}) };
	const deps = {
		exec: input.exec,
		env,
		...(input.fileSize ? { fileSize: input.fileSize } : {}),
		...(input.deviceIo ? { deviceIo: input.deviceIo } : {}),
		...(input.fileDigest ? { fileDigest: input.fileDigest } : {}),
	};
	return {
		installedHash: () => installedAt(getInstall(store, platform, deviceId, bundleId)?.hash),
		confirm: () => probeApp(deps, target, bundleId),
		matches: async (cachedPath, installed) => {
			// a phone has no container to stat: the install record named this build, devicectl names its version
			if (isPhoneIos(target)) return ok(await phoneAppMatches(input.exec, cachedPath, installed));
			// the container this process recorded at install, executable untouched: that install (17-7, no plutil)
			const record = getInstall(store, platform, deviceId, bundleId);
			const container = installed.container;
			if (container !== undefined && record?.container === container && record.exeStamp !== undefined) {
				if ((await executableStamp(container, input.fileStamp)) === record.exeStamp) return ok(true);
			}
			return appMatchesArtifact(deps, target, bundleId, cachedPath, container);
		},
		uninstall: async () => {
			input.log(`uninstalling ${bundleId} from ${deviceId} (${input.installMode ?? "reinstall"})`);
			const gone = await uninstallApp(deps, target, bundleId);
			return gone.success && input.resetKeychain ? resetSimKeychain(deps, target) : gone;
		},
		reset: () => {
			input.log(`resetting ${bundleId} data on ${deviceId} (clean)`);
			const fs = input.resetFs ?? nodeResetFs;
			return resetAppData({ ...deps, fs }, target, bundleId, { keychain: input.resetKeychain === true });
		},
		install: async (appPath) => {
			input.log(`installing ${appPath} on ${deviceId}`);
			const done = await installAndProbe(deps, target, appPath, bundleId);
			if (!done.success) return done;
			const { container } = done.data;
			const exeStamp = container === undefined ? undefined : await executableStamp(container, input.fileStamp);
			recordInstall(store, {
				platform,
				deviceId,
				bundleId,
				hash: installKey(),
				installedAt: input.now(),
				...(container !== undefined ? { container } : {}),
				...(exeStamp !== undefined ? { exeStamp } : {}),
			});
			return ok(undefined);
		},
	};
}

/** The device target a kind key was made for, if any (only `dev` / `release` have one). */
function deviceOf(key: KindBuildKey | undefined): DeviceTarget | undefined {
	return key?.kind === "dev" || key?.kind === "release" ? key.device : undefined;
}

export type EnsureKindInput = Omit<EnsureInput, "hash" | "kind" | "project"> & {
	/** the project as loaded (kind-less); `ensureKindBuild` resolves it as the kind of `key` */
	project: Project;
	/** which build: `dev`, the `simulator-base`, or a `release` (a repack is made from a base, not built) */
	key: KindBuildKey;
	/** the key `computeCacheKey` gives the kind's project: what a local build is verified against (`computeKindKey().buildKey`) */
	buildKey: string;
};

/**
 * `ensureApp` for one build of a kind, through the same cache / EAS / local-build / install pipeline: cached under
 * `kindDir`, keyed (cache, build lock, install record) by `kindHash(key)`, built with the kind's command and env
 * (`projectForKind`). EAS never supplies the simulator base. A `dev` build whose project's kind-less build is the same
 * build (`kindlessIsDev`) also finds the kind-less row and legacy dirs of its fingerprint; other kinds never do.
 */
export async function ensureKindBuild(input: EnsureKindInput): AsyncResult<EnsureResult> {
	const { key, buildKey, project, ...rest } = input;
	const kindless =
		key.kind === "dev" && !key.device && kindlessIsDev(project, input.platform) ? key.nativeFp : undefined;
	return ensureApp({
		...rest,
		project: projectForKind(project, buildKindOfKey(key), deviceOf(key)),
		hash: kindHash(key),
		kind: { key, buildKey, ...(kindless !== undefined ? { kindless } : {}) },
	});
}
