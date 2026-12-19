import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok } from "@delacour/warden-types/result";
import type { Exec, ExecResult } from "../exec";
import { createGitFactsCache } from "../git-facts";
import type { PodsInstallOptions } from "../pods/pods.types";
import { machineAbi } from "./android-abi";
import { IOS_BUILD_RESULT_BUNDLE } from "./builds.defaults";
import { fakeApp, testProject } from "./builds.testing";
import { releaseKey } from "./fingerprint";
import { combineKey, jsInputsHash } from "./js-inputs";
import {
	artifactCandidates,
	type LocalPodsDeps,
	localBuildEnv,
	locateArtifact,
	runLocalBuild,
	snapshotArtifacts,
} from "./local";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "warden-local-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SIM = join("Build", "Products", "Debug-iphonesimulator");

function age(path: string, secondsAgo: number): void {
	const t = Date.now() / 1000 - secondsAgo;
	utimesSync(path, t, t);
}

/**
 * Fake `plutil -extract <key> raw -o - <file>`: the test plists are JSON objects; a missing key or
 * file fails like the real tool (exit 1).
 */
function fakePlutil(cmd: readonly string[]): ExecResult | undefined {
	if (cmd[0] !== "plutil" || cmd[1] !== "-extract") return undefined;
	try {
		const value = (JSON.parse(readFileSync(cmd[6] ?? "", "utf8")) as Record<string, unknown>)[cmd[2] ?? ""];
		if (typeof value === "string") return { exitCode: 0, stdout: `${value}\n`, stderr: "" };
	} catch {}
	return { exitCode: 1, stdout: "", stderr: "No value at that key path or invalid key path" };
}

/** Give a fake `.app` its bundle id. */
function bundled(app: string, id = "com.x.app"): string {
	writeFileSync(join(app, "Info.plist"), JSON.stringify({ CFBundleIdentifier: id }));
	return app;
}

/** A DerivedData project dir whose `info.plist` records the workspace it builds. */
function derivedProject(dd: string, name: string, workspace: string): string {
	derivedFor(dd, name, workspace);
	return join(dd, name);
}

/** Mark DerivedData project dir `dd/<name>` as Xcode's build dir for `workspace`. */
function derivedFor(dd: string, name: string, workspace: string): void {
	mkdirSync(join(dd, name), { recursive: true });
	writeFileSync(
		join(dd, name, "info.plist"),
		`<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>WorkspacePath</key>\n\t<string>${workspace}</string>\n</dict>\n</plist>\n`
	);
}

const NOTHING = new Map<string, number>();

describe("locateArtifact", () => {
	test("iOS: newest .app across ios/build and DerivedData, after the build start", () => {
		const root = join(dir, "app");
		const dd = join(dir, "DerivedData");
		const old = fakeApp(join(dd, "Other-abc", SIM), "Other.app");
		derivedFor(dd, "App-xyz", join(root, "ios", "App.xcworkspace"));
		const fresh = fakeApp(join(dd, "App-xyz", SIM), "App.app");
		const local = fakeApp(join(root, "ios", "build", SIM), "Local.app");
		age(old, 3600);
		age(local, 60);
		age(fresh, 5);
		expect(artifactCandidates(root, "ios", dd).sort()).toEqual([fresh, local, old].sort());
		expect(locateArtifact(root, "ios", dd, NOTHING)).toEqual({ kind: "rebuilt", path: fresh });
	});

	test("a device target looks in -iphoneos, never in -iphonesimulator", () => {
		const root = join(dir, "app");
		const dd = join(dir, "DerivedData");
		const phone = fakeApp(join(root, "ios", "build", "Build", "Products", "Release-iphoneos"), "App.app");
		fakeApp(join(root, "ios", "build", "Build", "Products", "Release-iphonesimulator"), "Sim.app");
		expect(artifactCandidates(root, "ios", dd, "Release", "device")).toEqual([phone]);
		expect(artifactCandidates(root, "ios", dd, "Release").map((p) => p.endsWith("Sim.app"))).toEqual([true]);
		const before = snapshotArtifacts(root, "ios", dd, "Release", "device");
		expect(locateArtifact(root, "ios", dd, before, "Release", new Set(), "device")).toEqual({
			kind: "up-to-date",
			path: phone,
		});
	});

	test("a candidate rewritten during the build beats a newer-looking unchanged one", () => {
		const root = join(dir, "app");
		const dd = join(dir, "DerivedData");
		const kept = fakeApp(join(root, "ios", "build", SIM), "Kept.app");
		derivedFor(dd, "App-xyz", join(root, "ios", "App.xcworkspace"));
		const rebuilt = fakeApp(join(dd, "App-xyz", SIM), "App.app");
		age(rebuilt, 60);
		age(kept, 5);
		const before = snapshotArtifacts(root, "ios", dd);
		age(rebuilt, 30);
		expect(locateArtifact(root, "ios", dd, before)).toEqual({ kind: "rebuilt", path: rebuilt });
	});

	test("Android: an up-to-date apk the build did not rewrite is still found", () => {
		const out = join(dir, "android", "app", "build", "outputs", "apk", "release");
		mkdirSync(out, { recursive: true });
		const apk = join(out, "app-release.apk");
		writeFileSync(apk, "apk");
		age(apk, 3600);
		const before = snapshotArtifacts(dir, "android", join(dir, "dd"), "Release");
		expect(before.get(apk)).toBeGreaterThan(0);
		expect(locateArtifact(dir, "android", join(dir, "dd"), before, "Release")).toEqual({
			kind: "up-to-date",
			path: apk,
		});
	});

	test("iOS: an unchanged .app is taken from this project's DerivedData, never another workspace's", () => {
		const root = join(dir, "app");
		const dd = join(dir, "DerivedData");
		derivedFor(dd, "Other-abc", join(dir, "other", "ios", "Other.xcworkspace"));
		derivedFor(dd, "Nested-def", join(root, ".claude", "worktrees", "x", "ios", "App.xcworkspace"));
		const foreign = fakeApp(join(dd, "Other-abc", SIM), "Other.app");
		const nested = fakeApp(join(dd, "Nested-def", SIM), "App.app");
		expect(locateArtifact(root, "ios", dd, snapshotArtifacts(root, "ios", dd))).toBeUndefined();

		derivedFor(dd, "App-xyz", join(root, "ios", "App&amp;Co.xcworkspace"));
		const own = fakeApp(join(dd, "App-xyz", SIM), "App.app");
		age(own, 60);
		age(foreign, 5);
		age(nested, 5);
		expect(locateArtifact(root, "ios", dd, snapshotArtifacts(root, "ios", dd))).toEqual({
			kind: "up-to-date",
			path: own,
		});
	});

	test("iOS: the root is matched through symlinks (/var vs /private/var)", () => {
		const root = join(dir, "app");
		const dd = join(dir, "DerivedData");
		const link = join(dir, "link");
		mkdirSync(join(root, "ios"), { recursive: true });
		symlinkSync(root, link);
		derivedFor(dd, "App-xyz", join(realpathSync(root), "ios", "App.xcworkspace"));
		const own = fakeApp(join(dd, "App-xyz", SIM), "App.app");
		expect(locateArtifact(link, "ios", dd, snapshotArtifacts(link, "ios", dd))).toEqual({
			kind: "up-to-date",
			path: own,
		});
	});

	test("a foreign .app rewritten during an up-to-date build loses to this project's own", () => {
		const root = join(dir, "app");
		const dd = join(dir, "DerivedData");
		derivedFor(dd, "Other-abc", join(dir, "other", "ios", "Other.xcworkspace"));
		const foreign = fakeApp(join(dd, "Other-abc", SIM), "Other.app");
		const own = fakeApp(join(root, "ios", "build", SIM), "App.app");
		age(own, 3600);
		age(foreign, 3600);
		const before = snapshotArtifacts(root, "ios", dd);
		age(foreign, 1);
		expect(locateArtifact(root, "ios", dd, before)).toEqual({ kind: "up-to-date", path: own });
	});

	test("rewritten output of unknown owner is still taken when nothing of ours is there", () => {
		const root = join(dir, "app");
		const dd = join(dir, "DerivedData");
		const before = snapshotArtifacts(root, "ios", dd);
		const fresh = fakeApp(join(dd, "App-xyz", SIM), "App.app");
		expect(locateArtifact(root, "ios", dd, before)).toEqual({ kind: "rebuilt", path: fresh });
	});

	test("Android: two unchanged release flavors are ambiguous", () => {
		const apks = join(dir, "android", "app", "build", "outputs", "apk");
		const paths = ["fooRelease", "barRelease"].map((v) => {
			mkdirSync(join(apks, v), { recursive: true });
			writeFileSync(join(apks, v, `app-${v}.apk`), "apk");
			return join(apks, v, `app-${v}.apk`);
		});
		const dd = join(dir, "dd");
		const res = locateArtifact(dir, "android", dd, snapshotArtifacts(dir, "android", dd, "Release"), "Release");
		expect(res?.kind).toBe("ambiguous");
		if (res?.kind === "ambiguous") expect(res.paths.sort()).toEqual(paths.sort());
	});

	test("iOS: a DerivedData dir without a readable WorkspacePath is not ours", () => {
		const root = join(dir, "app");
		const dd = join(dir, "DerivedData");
		fakeApp(join(dd, "App-xyz", SIM), "App.app");
		expect(locateArtifact(root, "ios", dd, snapshotArtifacts(root, "ios", dd))).toBeUndefined();
	});

	test("iOS: Release looks in Release-iphonesimulator only", () => {
		const root = join(dir, "app");
		const dd = join(dir, "DerivedData");
		const debug = fakeApp(join(dd, "App-xyz", SIM), "Debug.app");
		const release = fakeApp(join(dd, "App-xyz", join("Build", "Products", "Release-iphonesimulator")), "Rel.app");
		const local = fakeApp(join(root, "ios", "build", join("Build", "Products", "Release-iphonesimulator")), "Loc.app");
		expect(artifactCandidates(root, "ios", dd, "Release").sort()).toEqual([local, release].sort());
		expect(artifactCandidates(root, "ios", dd).sort()).toEqual([debug]);
	});

	test("Android: Release picks only release apks", () => {
		const apk = join(dir, "android", "app", "build", "outputs", "apk");
		for (const variant of ["debug", "release"]) {
			mkdirSync(join(apk, variant), { recursive: true });
			writeFileSync(join(apk, variant, `app-${variant}.apk`), "apk");
		}
		expect(artifactCandidates(dir, "android", join(dir, "dd"), "Release")).toEqual([
			join(apk, "release", "app-release.apk"),
		]);
		expect(artifactCandidates(dir, "android", join(dir, "dd"), "Debug")).toEqual([join(apk, "debug", "app-debug.apk")]);
	});

	test("Android: .apk under android/app/build/outputs/apk", () => {
		const out = join(dir, "android", "app", "build", "outputs", "apk", "debug");
		mkdirSync(out, { recursive: true });
		writeFileSync(join(out, "app-debug.apk"), "apk");
		expect(locateArtifact(dir, "android", join(dir, "dd"), NOTHING)).toEqual({
			kind: "rebuilt",
			path: join(out, "app-debug.apk"),
		});
	});
});

describe("runLocalBuild", () => {
	test("a Release build is found in Release-iphonesimulator", async () => {
		const root = join(dir, "app");
		const dd = join(dir, "Library", "Developer", "Xcode", "DerivedData");
		const out = join(
			derivedProject(dd, "App-xyz", join(root, "ios", "App.xcworkspace")),
			"Build",
			"Products",
			"Release-iphonesimulator"
		);
		const exec: Exec = async (cmd) => {
			if (cmd[2] === "xcode-release") {
				bundled(fakeApp(out, "App.app"));
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			return fakePlutil(cmd) ?? { exitCode: 0, stdout: '{"hash":"h1"}', stderr: "" };
		};
		const project = testProject({
			root,
			fingerprintCommand: "fp",
			buildConfiguration: "Release",
			build: { ios: "xcode-release", android: "x" },
		});
		const res = await runLocalBuild({
			exec,
			project,
			platform: "ios",
			hash: releaseKey("h1"),
			env: { HOME: dir },
			log: () => {},
		});
		expect(res).toEqual({ success: true, data: { artifact: join(out, "App.app") } });
	});

	function setup(fingerprints: string[]) {
		const root = join(dir, "app");
		const out = join(root, "android", "app", "build", "outputs", "apk", "debug");
		const calls: string[] = [];
		const exec: Exec = async (cmd, opts) => {
			calls.push(`${opts?.cwd} ${cmd.join(" ")}`);
			if (cmd[2] === "gradle-build") {
				mkdirSync(out, { recursive: true });
				writeFileSync(join(out, "app-debug.apk"), "apk");
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if (cmd[2] === "fp") return { exitCode: 0, stdout: `{"hash":"${fingerprints.shift()}"}`, stderr: "" };
			return { exitCode: 1, stdout: "", stderr: "BUILD FAILED" };
		};
		const project = testProject({
			root,
			fingerprintCommand: "fp",
			build: { ios: "xcode-fail", android: "gradle-build" },
		});
		return { root, out, calls, exec, project };
	}
	const base = { env: { HOME: "/nope" }, log: () => {} };

	test("builds, locates, verifies the fingerprint", async () => {
		const s = setup(["h1"]);
		const res = await runLocalBuild({ ...base, exec: s.exec, project: s.project, platform: "android", hash: "h1" });
		expect(res).toEqual({ success: true, data: { artifact: join(s.out, "app-debug.apk") } });
		expect(s.calls).toContain(`${s.root} sh -c gradle-build`);
	});

	test("WARDEN_ANDROID_ABI from the caller's env reaches the Gradle command (a host's ABI, not only process.env)", async () => {
		const s = setup(["h1", "h1"]);
		const envs: Array<Record<string, string | undefined> | undefined> = [];
		const exec: Exec = async (cmd, opts) => {
			if (cmd[2] === "gradle-build") envs.push(opts?.env);
			return s.exec(cmd, opts);
		};
		const abi = machineAbi(process.arch);
		const run = (env: Record<string, string>) =>
			runLocalBuild({
				...base,
				env: { ...base.env, ...env },
				exec,
				project: s.project,
				platform: "android",
				hash: "h1",
			});
		expect((await run({ WARDEN_ANDROID_ABI: abi })).success).toBe(true);
		expect((await run({})).success).toBe(true);
		expect(envs[0]?.WARDEN_ANDROID_ABI).toBe(abi);
		expect(envs[1] && "WARDEN_ANDROID_ABI" in envs[1]).toBe(false);
	});

	test("the build command's output lines go to `output`; probes stay quiet", async () => {
		const s = setup(["h1"]);
		const seen: string[] = [];
		const exec: Exec = async (cmd, opts) => {
			if (cmd[2] === "gradle-build") opts?.onLine?.("> Task :app:assembleDebug");
			else if (opts?.onLine) seen.push(`probe got onLine: ${cmd.join(" ")}`);
			return s.exec(cmd, opts);
		};
		const res = await runLocalBuild({
			...base,
			exec,
			project: s.project,
			platform: "android",
			hash: "h1",
			output: (line) => seen.push(line),
		});
		expect(res.success).toBe(true);
		expect(seen).toEqual(["> Task :app:assembleDebug"]);
	});

	/** A heartbeat whose timer the test fires by hand, on a clock the test moves. */
	function manualHeartbeat() {
		const state = { clock: 0, tick: undefined as (() => void) | undefined, everyMs: 0, stopped: false };
		const heartbeat = {
			everyMs: 60_000,
			now: () => state.clock,
			schedule: (fn: () => void, ms: number) => {
				state.tick = fn;
				state.everyMs = ms;
				return () => {
					state.stopped = true;
				};
			},
		};
		return { state, heartbeat };
	}

	test("heartbeat: a long build logs how long it has run and its last output line", async () => {
		const s = setup(["h1"]);
		const { state, heartbeat } = manualHeartbeat();
		const logs: string[] = [];
		const exec: Exec = async (cmd, opts) => {
			if (cmd[2] === "gradle-build") {
				state.clock = 60_000;
				state.tick?.();
				opts?.onLine?.("\u001b[32m> Task :app:compileDebugKotlin\u001b[0m   ");
				opts?.onLine?.("   ");
				state.clock = 125_000;
				state.tick?.();
			}
			return s.exec(cmd, opts);
		};
		const res = await runLocalBuild({
			...base,
			log: (line) => logs.push(line),
			exec,
			project: s.project,
			platform: "android",
			hash: "h1",
			heartbeat,
		});
		expect(res.success).toBe(true);
		expect(state.everyMs).toBe(60_000);
		expect(logs.filter((line) => line.startsWith("still building"))).toEqual([
			"still building android (1m 0s)",
			"still building android (2m 5s): > Task :app:compileDebugKotlin",
		]);
		expect(state.stopped).toBe(true);
	});

	test("heartbeat: stopped when the build fails too", async () => {
		const s = setup(["h1"]);
		const { state, heartbeat } = manualHeartbeat();
		const res = await runLocalBuild({
			...base,
			exec: s.exec,
			project: s.project,
			platform: "ios",
			hash: "h1",
			heartbeat,
		});
		expect(res.success).toBe(false);
		expect(state.stopped).toBe(true);
	});

	test("no heartbeat unless asked", async () => {
		const s = setup(["h1"]);
		const logs: string[] = [];
		const exec: Exec = async (cmd, opts) => {
			if (cmd[2] === "gradle-build") opts?.onLine?.("> Task :app:assembleDebug");
			return s.exec(cmd, opts);
		};
		await runLocalBuild({
			...base,
			log: (l) => logs.push(l),
			exec,
			project: s.project,
			platform: "android",
			hash: "h1",
		});
		expect(logs.some((line) => line.startsWith("still building"))).toBe(false);
	});

	test("a green build keeps its whole output in the build log too", async () => {
		const s = setup(["h1"]);
		const exec: Exec = async (cmd, opts) => {
			if (cmd[2] === "gradle-build") {
				await s.exec(cmd, opts);
				return { exitCode: 0, stdout: "> Task :app:assembleDebug\nBUILD SUCCESSFUL\n", stderr: "" };
			}
			return s.exec(cmd, opts);
		};
		const wh = join(dir, "wh");
		const res = await runLocalBuild({
			...base,
			exec,
			project: s.project,
			platform: "android",
			hash: "h1",
			wardenHome: wh,
		});
		expect(res.success).toBe(true);
		expect(readFileSync(join(wh, "logs", "build-android-h1.log"), "utf8")).toContain("BUILD SUCCESSFUL");
	});

	test("fingerprint changed during build, native dir already there → error (a real native edit)", async () => {
		const s = setup(["h2"]);
		mkdirSync(join(s.root, "android"), { recursive: true });
		const res = await runLocalBuild({ ...base, exec: s.exec, project: s.project, platform: "android", hash: "h1" });
		expect(res.success).toBe(false);
		if (!res.success) expect(res.error).toContain("fingerprint changed");
	});

	/** A Release project whose build command leaves `android/` untouched (Gradle: every task UP-TO-DATE). */
	function upToDate(exitCode: number) {
		const root = join(dir, "app");
		const apks = join(root, "android", "app", "build", "outputs", "apk");
		const logs: string[] = [];
		const exec: Exec = async (cmd) => {
			if (cmd[2] === "gradle-noop") return { exitCode, stdout: "", stderr: exitCode === 0 ? "" : "BUILD FAILED" };
			return { exitCode: 0, stdout: '{"hash":"h1"}', stderr: "" };
		};
		const project = testProject({
			root,
			fingerprintCommand: "fp",
			buildConfiguration: "Release",
			build: { ios: "x", android: "gradle-noop" },
		});
		const apk = (variant: string) => {
			mkdirSync(join(apks, variant), { recursive: true });
			const path = join(apks, variant, `app-${variant}.apk`);
			writeFileSync(path, "apk");
			age(path, 3600);
			return path;
		};
		const run = () =>
			runLocalBuild({
				exec,
				project,
				platform: "android",
				hash: releaseKey("h1"),
				env: { HOME: "/nope" },
				log: (line) => logs.push(line),
			});
		return { apk, run, logs };
	}

	test("an up-to-date Gradle build reuses the apk it did not rewrite", async () => {
		const s = upToDate(0);
		const release = s.apk("release");
		expect(await s.run()).toEqual({ success: true, data: { artifact: release } });
		expect(s.logs.some((l) => l.includes("up to date"))).toBe(true);
	});

	test("an up-to-date Release build never takes the debug apk", async () => {
		const s = upToDate(0);
		s.apk("debug");
		const res = await s.run();
		expect(res.success).toBe(false);
		if (!res.success) expect(res.error).toContain("no Release .apk was found");
	});

	test("an up-to-date build with two release flavors on disk refuses to guess", async () => {
		const s = upToDate(0);
		s.apk("fooRelease");
		s.apk("barRelease");
		const res = await s.run();
		expect(res.success).toBe(false);
		if (!res.success) expect(res.error).toContain("could be stale");
	});

	test("a failed build never falls back to the apk already on disk", async () => {
		const s = upToDate(1);
		s.apk("release");
		const res = await s.run();
		expect(res.success).toBe(false);
		if (!res.success) expect(res.error).toContain("BUILD FAILED");
	});

	test("build command fails → error", async () => {
		const s = setup([]);
		const res = await runLocalBuild({ ...base, exec: s.exec, project: s.project, platform: "ios", hash: "h1" });
		expect(res.success).toBe(false);
		if (!res.success) expect(res.error).toContain("BUILD FAILED");
	});
});

describe("runLocalBuild compiler cache env", () => {
	function iosSetup() {
		const root = join(dir, "app");
		const out = join(root, "ios", "build", SIM);
		// an already prebuilt project: no mid-build `git status` snapshot, only the git facts' spawns
		mkdirSync(join(root, "ios"), { recursive: true });
		const envs: Array<Record<string, string | undefined> | undefined> = [];
		const gitCalls: string[] = [];
		const exec: Exec = async (cmd, opts) => {
			const joined = cmd.join(" ");
			if (cmd[0] === "git") {
				gitCalls.push(joined);
				return { exitCode: 0, stdout: `${root}\n${root}/.git\nrefs/heads/main\n`, stderr: "" };
			}
			if (joined === "which ccache") return { exitCode: 0, stdout: "/opt/homebrew/bin/ccache\n", stderr: "" };
			if (joined === "xcode-select -p") return { exitCode: 0, stdout: "/X/Xcode.app/Contents/Developer\n", stderr: "" };
			if (joined.startsWith("plutil -extract CFBundleShortVersionString"))
				return { exitCode: 0, stdout: "26.0\n", stderr: "" };
			if (joined.startsWith("plutil -extract ProductBuildVersion"))
				return { exitCode: 0, stdout: "17A400\n", stderr: "" };
			if (cmd[2] === "xb") {
				envs.push(opts?.env);
				fakeApp(out, "A.app");
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			return { exitCode: 0, stdout: '{"hash":"h1"}', stderr: "" };
		};
		const project = testProject({ root, fingerprintCommand: "fp", build: { ios: "xb", android: "x" } });
		return { root, envs, gitCalls, exec, project };
	}
	const common = { log: () => {} };

	test("a failed iOS build reports file:line errors and keeps the full log", async () => {
		const s = iosSetup();
		const bad = "/src/App/Bad.swift:2:14: error: cannot convert value of type 'String' to specified type 'Int'";
		const exec: Exec = async (cmd, opts) =>
			cmd[2] === "xb" ? { exitCode: 65, stdout: `noise\n${bad}\n`, stderr: "** BUILD FAILED **\n" } : s.exec(cmd, opts);
		const result = await runLocalBuild({
			...common,
			exec,
			project: s.project,
			platform: "ios",
			hash: "h1",
			env: { HOME: dir },
			wardenHome: join(dir, "wh"),
		});
		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toContain("local build failed");
		expect(result.error).toContain("1 error: /src/App/Bad.swift:2:14: cannot convert value");
		const logPath = /full log: (\S+)/.exec(result.error)?.[1] ?? "";
		expect(logPath.startsWith(join(dir, "wh", "logs"))).toBe(true);
		expect(readFileSync(logPath, "utf8")).toContain(bad);
	});

	test("a failed iOS build with a fresh result bundle reports its errors and names the bundle", async () => {
		const s = iosSetup();
		const fixture = readFileSync(
			join(import.meta.dir, "..", "__fixtures__", "xcresult", "build-results.failed.json"),
			"utf8"
		);
		const bundle = join(s.root, "ios", IOS_BUILD_RESULT_BUNDLE);
		const exec: Exec = async (cmd, opts) => {
			if (cmd[2] === "xb") {
				mkdirSync(bundle, { recursive: true });
				return { exitCode: 65, stdout: "noise\n", stderr: "** BUILD FAILED **\n" };
			}
			if (cmd[0] === "xcrun" && cmd.includes(bundle)) return { exitCode: 0, stdout: fixture, stderr: "" };
			return s.exec(cmd, opts);
		};
		const result = await runLocalBuild({
			...common,
			exec,
			project: s.project,
			platform: "ios",
			hash: "h1",
			env: { HOME: dir },
			wardenHome: join(dir, "wh"),
		});
		expect(result.success).toBe(false);
		if (result.success) return;
		expect(result.error).toContain("1 error: /Users/dev/Demo/Sources/Demo/Demo.swift:1: Cannot convert");
		expect(result.error).toContain(`result bundle: ${bundle}`);
	});

	test("a result bundle left by an earlier build is not read", async () => {
		const s = iosSetup();
		const bundle = join(s.root, "ios", IOS_BUILD_RESULT_BUNDLE);
		mkdirSync(bundle, { recursive: true });
		utimesSync(bundle, new Date(0), new Date(0));
		const xcrun: string[][] = [];
		const exec: Exec = async (cmd, opts) => {
			if (cmd[2] === "xb") return { exitCode: 65, stdout: "error: plain\n", stderr: "" };
			if (cmd[0] === "xcrun") xcrun.push([...cmd]);
			return s.exec(cmd, opts);
		};
		const result = await runLocalBuild({
			...common,
			exec,
			project: s.project,
			platform: "ios",
			hash: "h1",
			env: { HOME: dir },
			wardenHome: join(dir, "wh"),
		});
		expect(result.success).toBe(false);
		expect(xcrun).toEqual([]);
		if (!result.success) expect(result.error).toContain("1 error: plain");
	});

	test("iOS build gets ccache env", async () => {
		const s = iosSetup();
		await runLocalBuild({
			...common,
			exec: s.exec,
			project: s.project,
			platform: "ios",
			hash: "h1",
			env: { HOME: dir },
			wardenHome: "/w",
		});
		expect(s.envs[0]).toMatchObject({
			USE_CCACHE: "1",
			CCACHE_DIR: "/w/ccache",
			CCACHE_BASEDIR: s.root,
			COMPILATION_CACHE_ENABLE_CACHING: "YES",
			CCACHE_BINARY: "/opt/homebrew/bin/ccache",
			EXPO_NO_TELEMETRY: "1",
		});
	});

	test("localBuildEnv is the caching env the build adds, so `warden pods install` keys pods like the build does", async () => {
		const s = iosSetup();
		const env = await localBuildEnv({ exec: s.exec, project: s.project, platform: "ios", env: {}, wardenHome: "/w" });
		expect(env).toMatchObject({
			USE_CCACHE: "1",
			CCACHE_DIR: "/w/ccache",
			CCACHE_BASEDIR: s.root,
			CCACHE_BINARY: "/opt/homebrew/bin/ccache",
		});
		const off = await localBuildEnv({
			exec: s.exec,
			project: s.project,
			platform: "ios",
			env: {},
			compilerCache: false,
		});
		expect(off.USE_CCACHE).toBeUndefined();
	});

	test("no ccache on PATH → no CCACHE_BINARY, the build still runs", async () => {
		const s = iosSetup();
		const exec: Exec = async (cmd, opts) =>
			cmd.join(" ") === "which ccache" ? { exitCode: 1, stdout: "", stderr: "" } : s.exec(cmd, opts);
		await runLocalBuild({
			...common,
			exec,
			project: s.project,
			platform: "ios",
			hash: "h1",
			env: { HOME: dir },
			wardenHome: "/w",
		});
		expect(s.envs[0]?.USE_CCACHE).toBe("1");
		expect(s.envs[0]?.CCACHE_BINARY).toBeUndefined();
	});

	test("a caller's own CCACHE_BINARY wins over the PATH lookup", async () => {
		const s = iosSetup();
		await runLocalBuild({
			...common,
			exec: s.exec,
			project: s.project,
			platform: "ios",
			hash: "h1",
			env: { HOME: dir, CCACHE_BINARY: "/custom/ccache" },
			wardenHome: "/w",
		});
		expect(s.envs[0]?.CCACHE_BINARY).toBe("/custom/ccache");
	});

	test("the ccache base dir is the git facts' toplevel: one rev-parse, shared through the git cache", async () => {
		const s = iosSetup();
		const git = createGitFactsCache();
		await runLocalBuild({
			...common,
			exec: s.exec,
			project: s.project,
			platform: "ios",
			hash: "h1",
			env: { HOME: dir },
			wardenHome: "/w",
			git,
		});
		expect(s.gitCalls).toEqual(["git rev-parse --show-toplevel --git-common-dir --symbolic-full-name HEAD"]);
		expect(s.envs[0]?.CCACHE_BASEDIR).toBe(s.root);
	});

	test("facts the caller already read cost no git spawn at all", async () => {
		const s = iosSetup();
		const git = createGitFactsCache();
		git.store(s.root, { toplevel: s.root, commonDir: join(s.root, ".git"), branch: "main" });
		await runLocalBuild({
			...common,
			exec: s.exec,
			project: s.project,
			platform: "ios",
			hash: "h1",
			env: { HOME: dir },
			wardenHome: "/w",
			git,
		});
		expect(s.gitCalls).toEqual([]);
		expect(s.envs[0]?.CCACHE_BASEDIR).toBe(s.root);
	});

	test("a project outside any checkout still builds, with no ccache base dir", async () => {
		const s = iosSetup();
		const exec: Exec = async (cmd, opts) =>
			cmd[0] === "git" ? { exitCode: 128, stdout: "", stderr: "fatal" } : s.exec(cmd, opts);
		await runLocalBuild({
			...common,
			exec,
			project: s.project,
			platform: "ios",
			hash: "h1",
			env: { HOME: dir },
			wardenHome: "/w",
			git: createGitFactsCache(),
		});
		expect(s.envs[0]?.USE_CCACHE).toBe("1");
		expect(s.envs[0]?.CCACHE_BASEDIR).toBeUndefined();
	});

	test("compilerCache:false → no cache env", async () => {
		const s = iosSetup();
		await runLocalBuild({
			...common,
			exec: s.exec,
			project: s.project,
			platform: "ios",
			hash: "h1",
			env: { HOME: dir },
			compilerCache: false,
		});
		expect(s.envs[0]).toEqual({ EXPO_NO_TELEMETRY: "1" });
	});

	test("a kind's env (project.buildEnv) reaches the build command", async () => {
		const s = iosSetup();
		await runLocalBuild({
			...common,
			exec: s.exec,
			project: { ...s.project, buildEnv: { EXPO_PUBLIC_API: "x" } },
			platform: "ios",
			hash: "h1",
			env: { HOME: dir },
			compilerCache: false,
		});
		expect(s.envs[0]).toEqual({ EXPO_PUBLIC_API: "x", EXPO_NO_TELEMETRY: "1" });
	});
});

describe("runLocalBuild: a fresh checkout's prebuild moves the fingerprint (17-1)", () => {
	const apkDir = (root: string) => join(root, "android", "app", "build", "outputs", "apk", "debug");

	/** Android host: the build creates `android/` (expo prebuild), `fp` prints `fingerprints` in turn, git status is `status()`. */
	function host(fingerprints: string[], status: () => string | undefined = () => "") {
		const root = join(dir, "app");
		const calls: string[] = [];
		const exec: Exec = async (cmd) => {
			const joined = cmd.join(" ");
			calls.push(joined);
			if (cmd[2] === "gradle-build") {
				mkdirSync(apkDir(root), { recursive: true });
				writeFileSync(join(apkDir(root), "app-debug.apk"), "apk");
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if (cmd[2] === "fp") return { exitCode: 0, stdout: `{"hash":"${fingerprints.shift()}"}`, stderr: "" };
			if (joined.startsWith("git status --porcelain")) {
				const out = status();
				return out === undefined
					? { exitCode: 128, stdout: "", stderr: "fatal" }
					: { exitCode: 0, stdout: out, stderr: "" };
			}
			return { exitCode: 127, stdout: "", stderr: joined };
		};
		const project = testProject({ root, fingerprintCommand: "fp", build: { ios: "x", android: "gradle-build" } });
		return { root, calls, exec, project };
	}
	const base = { env: { HOME: "/nope" }, log: () => {} };

	test("the build created android/ and the tree is otherwise unchanged → ok, with the post-build key", async () => {
		const s = host(["h2"]);
		const res = await runLocalBuild({ ...base, exec: s.exec, project: s.project, platform: "android", hash: "h1" });
		expect(res).toEqual({ success: true, data: { artifact: join(apkDir(s.root), "app-debug.apk"), postKey: "h2" } });
		const status = s.calls.filter((c) => c.startsWith("git status"));
		expect(status).toHaveLength(2);
		expect(status[0]).toContain(":(exclude)android");
	});

	test("a source edit during the build (git status moved) → error", async () => {
		const states = ["", " M src/a.ts\n"];
		const s = host(["h2"], () => states.shift());
		const res = await runLocalBuild({ ...base, exec: s.exec, project: s.project, platform: "android", hash: "h1" });
		expect(res.success).toBe(false);
		if (!res.success) expect(res.error).toContain("fingerprint changed");
	});

	test("not a git checkout (no status to compare) → error", async () => {
		const s = host(["h2"], () => undefined);
		const res = await runLocalBuild({ ...base, exec: s.exec, project: s.project, platform: "android", hash: "h1" });
		expect(res.success).toBe(false);
	});

	describe("JS-aware project", () => {
		const blob = (c: string) => c.repeat(40);
		/** `git ls-files` sees `src/a.ts` at `blobs()` (index first, then modified). */
		function jsHost(fingerprints: string[], blobs: string[]) {
			const s = host(fingerprints);
			const exec: Exec = async (cmd, opts) => {
				const joined = cmd.join(" ");
				if (joined.startsWith("git ls-files -z -v -s")) {
					s.calls.push(joined);
					return { exitCode: 0, stdout: `H 100644 ${blobs.shift()} 0\tsrc/a.ts\0`, stderr: "" };
				}
				if (joined.startsWith("git ls-files -z -m")) return { exitCode: 0, stdout: "", stderr: "" };
				return s.exec(cmd, opts);
			};
			return { ...s, exec, project: { ...s.project, jsInputs: ["src/**"] } };
		}
		const jsOf = async (id: string) => {
			const exec: Exec = async (cmd) =>
				cmd.includes("-s")
					? { exitCode: 0, stdout: `H 100644 ${id} 0\tsrc/a.ts\0`, stderr: "" }
					: { exitCode: 0, stdout: "", stderr: "" };
			const js = await jsInputsHash({ exec, root: "/r", jsInputs: ["src/**"] });
			if (!js.success) throw new Error(js.error);
			return js.data;
		};

		test("JS half unchanged → ok with the post-build key, no git status needed", async () => {
			const js = await jsOf(blob("a"));
			const s = jsHost(["n2"], [blob("a")]);
			const res = await runLocalBuild({
				...base,
				exec: s.exec,
				project: s.project,
				platform: "android",
				hash: combineKey("n1", js),
				native: "n1",
			});
			expect(res).toEqual({
				success: true,
				data: { artifact: join(apkDir(s.root), "app-debug.apk"), postKey: combineKey("n2", js) },
			});
			expect(s.calls.some((c) => c.startsWith("git status"))).toBe(false);
		});

		test("a build for another ABI (salted key) whose prebuild moved the native half → ok, salted post-build key", async () => {
			const js = await jsOf(blob("a"));
			const abi = machineAbi(process.arch) === "arm64-v8a" ? "x86_64" : "arm64-v8a";
			const salt = `abi:${abi}`;
			const s = jsHost(["n2"], [blob("a")]);
			const res = await runLocalBuild({
				...base,
				env: { ...base.env, WARDEN_ANDROID_ABI: abi },
				exec: s.exec,
				project: s.project,
				platform: "android",
				hash: combineKey(combineKey("n1", js), salt),
				native: "n1",
			});
			expect(res).toEqual({
				success: true,
				data: { artifact: join(apkDir(s.root), "app-debug.apk"), postKey: combineKey(combineKey("n2", js), salt) },
			});
		});

		test("JS half changed during the build → error", async () => {
			const js = await jsOf(blob("a"));
			const s = jsHost(["n2"], [blob("b")]);
			const res = await runLocalBuild({
				...base,
				exec: s.exec,
				project: s.project,
				platform: "android",
				hash: combineKey("n1", js),
				native: "n1",
			});
			expect(res.success).toBe(false);
			if (!res.success) expect(res.error).toContain("fingerprint changed");
		});
	});
});

describe("runLocalBuild: an up-to-date build leaves an old artifact (17-2)", () => {
	const RELEASE = join("android", "app", "build", "outputs", "apk");

	/** Release Android host whose build touches nothing (Gradle up to date) unless `during` says otherwise. */
	function host(fingerprint: string, during: (root: string) => void = () => {}) {
		const root = join(dir, "app");
		const outputs = join(root, RELEASE);
		mkdirSync(join(outputs, "release"), { recursive: true });
		const apk = join(outputs, "release", "app-release.apk");
		writeFileSync(apk, "apk");
		age(apk, 3600);
		const logs: string[] = [];
		const exec: Exec = async (cmd) => {
			if (cmd[2] === "gradle-build") {
				during(root);
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if (cmd[2] === "fp") return { exitCode: 0, stdout: `{"hash":"${fingerprint}"}`, stderr: "" };
			return { exitCode: 127, stdout: "", stderr: cmd.join(" ") };
		};
		const project = testProject({
			root,
			fingerprintCommand: "fp",
			buildConfiguration: "Release",
			build: { ios: "x", android: "gradle-build" },
		});
		const deps = {
			exec,
			project,
			platform: "android" as const,
			hash: releaseKey("h1"),
			env: { HOME: "/nope" },
			log: (line: string) => logs.push(line),
		};
		return { root, outputs, apk, logs, deps };
	}

	test("old APK, build exit 0, fingerprint unchanged → the existing APK, logged", async () => {
		const s = host("h1");
		const res = await runLocalBuild(s.deps);
		expect(res).toEqual({ success: true, data: { artifact: s.apk } });
		expect(s.logs).toContain(`build was up to date; reusing ${s.apk}`);
	});

	test("a newer androidTest/release APK is never picked", async () => {
		const s = host("h1", (root) => {
			const test = join(root, RELEASE, "androidTest", "release");
			mkdirSync(test, { recursive: true });
			writeFileSync(join(test, "app-release-androidTest.apk"), "test apk");
		});
		const res = await runLocalBuild(s.deps);
		expect(res).toEqual({ success: true, data: { artifact: s.apk } });
	});

	test("fingerprint differs (native dir already there) → still an error", async () => {
		const s = host("h2");
		const res = await runLocalBuild(s.deps);
		expect(res.success).toBe(false);
		if (!res.success) expect(res.error).toContain("fingerprint changed");
	});

	test("iOS: an old .app is used only when its bundle id is the project's", async () => {
		const root = join(dir, "app");
		const products = join(root, "ios", "build", SIM);
		const app = bundled(fakeApp(products, "App.app"));
		age(app, 3600);
		const exec: Exec = async (cmd) =>
			fakePlutil(cmd) ??
			(cmd[2] === "fp"
				? { exitCode: 0, stdout: '{"hash":"h1"}', stderr: "" }
				: { exitCode: 0, stdout: "", stderr: "" });
		const project = testProject({ root, fingerprintCommand: "fp", build: { ios: "noop", android: "x" } });
		const deps = {
			exec,
			project,
			platform: "ios" as const,
			hash: "h1",
			env: { HOME: dir },
			log: () => {},
		};
		expect(await runLocalBuild({ ...deps, compilerCache: false })).toEqual({ success: true, data: { artifact: app } });
		bundled(app, "com.other.app");
		const other = await runLocalBuild({ ...deps, compilerCache: false });
		expect(other.success).toBe(false);
	});
});

describe("runLocalBuild: iOS artifacts from other projects (17-3)", () => {
	const PRODUCTS = join("Build", "Products", "Debug-iphonesimulator");

	function host(build: (root: string, dd: string) => void) {
		const root = join(dir, "app");
		const dd = join(dir, "Library", "Developer", "Xcode", "DerivedData");
		mkdirSync(join(root, "ios", "example.xcworkspace"), { recursive: true });
		const calls: string[] = [];
		const exec: Exec = async (cmd) => {
			calls.push(cmd.join(" "));
			if (cmd[2] === "xb") {
				build(root, dd);
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			return (
				fakePlutil(cmd) ??
				(cmd[2] === "fp"
					? { exitCode: 0, stdout: '{"hash":"h1"}', stderr: "" }
					: { exitCode: 127, stdout: "", stderr: "" })
			);
		};
		const project = testProject({ root, fingerprintCommand: "fp", build: { ios: "xb", android: "x" } });
		const deps = {
			exec,
			project,
			platform: "ios" as const,
			hash: "h1",
			env: { HOME: dir },
			log: () => {},
			compilerCache: false,
		};
		return { root, dd, calls, deps };
	}
	const future = (path: string) => {
		const t = Date.now() / 1000 + 30;
		utimesSync(path, t, t);
	};

	test("a newer .app of another root's DerivedData project is ignored", async () => {
		let mine = "";
		const s = host((root, dd) => {
			mine = bundled(
				fakeApp(join(derivedProject(dd, "example-aaa", join(root, "ios", "example.xcworkspace")), PRODUCTS))
			);
			future(
				bundled(fakeApp(join(derivedProject(dd, "example-bbb", "/elsewhere/app/ios/example.xcworkspace"), PRODUCTS)))
			);
		});
		expect(await runLocalBuild(s.deps)).toEqual({ success: true, data: { artifact: mine } });
	});

	test("a .app with another bundle id (a UI test runner) is skipped", async () => {
		let app = "";
		const s = host((root) => {
			app = bundled(fakeApp(join(root, "ios", "build", PRODUCTS), "App.app"));
			future(bundled(fakeApp(join(root, "ios", "build", PRODUCTS), "AppUITests-Runner.app"), "com.x.app.xctrunner"));
		});
		expect(await runLocalBuild(s.deps)).toEqual({ success: true, data: { artifact: app } });
	});
});

describe("runLocalBuild: prebuilt React Native env", () => {
	test("RN 0.82 iOS: build env carries RCT_USE_*; user value wins; opt-out drops it", async () => {
		const root = join(dir, "rn");
		mkdirSync(join(root, "node_modules", "react-native"), { recursive: true });
		writeFileSync(join(root, "node_modules", "react-native", "package.json"), '{"version":"0.82.1"}');
		const seen: Array<Record<string, string> | undefined> = [];
		const exec: Exec = async (cmd, opts) => {
			if (cmd[0] === "sh") seen.push(opts?.env as Record<string, string> | undefined);
			return { exitCode: 1, stdout: "", stderr: "stop" };
		};
		const run = (env: Record<string, string | undefined>, extra = {}) =>
			runLocalBuild({
				exec,
				project: testProject({ root, ...extra }),
				platform: "ios",
				hash: "h",
				env,
				wardenHome: join(dir, "wh"),
				log: () => {},
				compilerCache: false,
			});
		await run({});
		await run({ RCT_USE_PREBUILT_RNCORE: "0" });
		await run({}, { prebuiltReactNative: false });
		expect(seen[0]).toMatchObject({ RCT_USE_PREBUILT_RNCORE: "1", RCT_USE_RN_DEP: "1" });
		expect(seen[1]?.RCT_USE_PREBUILT_RNCORE).toBeUndefined();
		expect(seen[1]?.RCT_USE_RN_DEP).toBe("1");
		expect(seen[2]?.RCT_USE_RN_DEP).toBeUndefined();
	});
});

describe("runLocalBuild: a stale CNG native dir is regenerated before the build", () => {
	const EXPO_RUN = "bunx expo run:android --no-install --no-bundler";
	const apkDir = (root: string) => join(root, "android", "app", "build", "outputs", "apk", "debug");

	/**
	 * Android CNG host: `android/` exists with a `stale` marker (an old prebuild), `git check-ignore` says
	 * whether it is git-ignored, the build command records whether the marker was still there, then makes the apk.
	 */
	function cng(opts: { ignored?: boolean; command?: string; buildExit?: number } = {}) {
		const root = join(dir, "app");
		mkdirSync(join(root, "android"), { recursive: true });
		writeFileSync(join(root, "android", "stale"), "old prebuild");
		const command = opts.command ?? EXPO_RUN;
		const seen = { staleAtBuild: undefined as boolean | undefined };
		/** the build command: records whether the stale marker survived, then fails or makes the apk */
		const build = () => {
			seen.staleAtBuild = existsSync(join(root, "android", "stale"));
			const buildExit = opts.buildExit ?? 0;
			if (buildExit !== 0) return { exitCode: buildExit, stdout: "", stderr: "BUILD FAILED" };
			mkdirSync(apkDir(root), { recursive: true });
			writeFileSync(join(apkDir(root), "app-debug.apk"), "apk");
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const ignoredExit = opts.ignored === false ? 1 : 0;
		const exec: Exec = async (cmd) => {
			const joined = cmd.join(" ");
			if (cmd[2] === command) return build();
			if (cmd[2] === "fp") return { exitCode: 0, stdout: '{"hash":"h1"}', stderr: "" };
			if (joined === "git check-ignore -q android") return { exitCode: ignoredExit, stdout: "", stderr: "" };
			if (joined.startsWith("git status --porcelain")) return { exitCode: 0, stdout: "", stderr: "" };
			return { exitCode: 127, stdout: "", stderr: joined };
		};
		const project = testProject({ root, fingerprintCommand: "fp", build: { ios: "x", android: command } });
		const logs: string[] = [];
		const run = (stamp: string | undefined) => {
			const written: string[] = [];
			const result = runLocalBuild({
				exec,
				project,
				platform: "android",
				hash: "h1",
				env: { HOME: "/nope" },
				log: (line) => logs.push(line),
				prebuildStamp: { read: () => stamp, write: (native) => written.push(native) },
			});
			return { result, written };
		};
		return { seen, logs, run };
	}

	test("prebuilt for another fingerprint → removed before the build, stamped after", async () => {
		const s = cng();
		const { result, written } = s.run("h0");
		expect((await result).success).toBe(true);
		expect(s.seen.staleAtBuild).toBe(false);
		expect(written).toEqual(["h1"]);
		expect(s.logs.join("\n")).toContain("android/ was prebuilt for native fingerprint h0 (now h1)");
	});

	test("no stamp (prebuilt outside warden) → removed: its fingerprint is unknown", async () => {
		const s = cng();
		const { result, written } = s.run(undefined);
		expect((await result).success).toBe(true);
		expect(s.seen.staleAtBuild).toBe(false);
		expect(written).toEqual(["h1"]);
		expect(s.logs.join("\n")).toContain("unknown native fingerprint");
	});

	test("prebuilt for this fingerprint → kept", async () => {
		const s = cng();
		const { result, written } = s.run("h1");
		expect((await result).success).toBe(true);
		expect(s.seen.staleAtBuild).toBe(true);
		expect(written).toEqual(["h1"]);
	});

	test("an Android build reports the keystore Gradle signed with, read from the prebuilt project", async () => {
		const s = cng();
		const app = join(dir, "app", "android", "app");
		mkdirSync(app, { recursive: true });
		writeFileSync(join(app, "debug.keystore"), "ks");
		writeFileSync(
			join(app, "build.gradle"),
			"signingConfigs { debug { storeFile file('debug.keystore') storePassword 'android' keyAlias 'androiddebugkey' keyPassword 'android' } }\nbuildTypes { debug { signingConfig signingConfigs.debug } }"
		);
		const { result } = s.run("h1");
		const built = await result;
		if (!built.success) throw new Error(built.error);
		expect(built.data.signing).toEqual({
			path: join(app, "debug.keystore"),
			alias: "androiddebugkey",
			storePass: "android",
			keyPass: "android",
		});
	});

	test("a committed (not git-ignored) native dir is never removed", async () => {
		const s = cng({ ignored: false });
		const { result } = s.run("h0");
		expect((await result).success).toBe(true);
		expect(s.seen.staleAtBuild).toBe(true);
	});

	test("a build command that does not prebuild keeps the dir", async () => {
		const s = cng({ command: "./gradlew assembleDebug" });
		const { result } = s.run("h0");
		expect((await result).success).toBe(true);
		expect(s.seen.staleAtBuild).toBe(true);
	});

	test("a failed build writes no stamp", async () => {
		const s = cng({ buildExit: 1 });
		const { result, written } = s.run("h0");
		expect((await result).success).toBe(false);
		expect(written).toEqual([]);
	});
});

describe("runLocalBuild pods cache", () => {
	const podsDeps = {
		store: {} as never,
		now: () => 0,
		pid: 1,
		pidAlive: () => true,
		sleep: async () => {},
		owner: { kind: "ci", runId: "r" } as const,
	};

	function podsSetup(
		build: string,
		opts: {
			install?: LocalPodsDeps["install"];
			env?: Record<string, string>;
			withPods?: boolean;
			platform?: "ios" | "android";
			podsEnv?: string[];
			podsCache?: false;
			compilerCache?: false;
		} = {}
	) {
		const root = join(dir, "app");
		const platform = opts.platform ?? "ios";
		mkdirSync(join(root, platform), { recursive: true });
		const calls: PodsInstallOptions[] = [];
		const envs: Record<string, string | undefined>[] = [];
		const logs: string[] = [];
		const install: LocalPodsDeps["install"] =
			opts.install ??
			(async (d, o) => {
				calls.push(o);
				envs.push(d.env);
				return ok({ kind: "hit" as const, key: "k1", mode: "cng" as const, ms: 800 });
			});
		const exec: Exec = async (cmd) => {
			if (cmd[2]?.startsWith("do-build")) {
				const out =
					platform === "ios"
						? join(root, "ios", "build", SIM)
						: join(root, "android", "app", "build", "outputs", "apk", "debug");
				if (platform === "ios") fakeApp(out);
				else {
					mkdirSync(out, { recursive: true });
					writeFileSync(join(out, "app-debug.apk"), "apk");
				}
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if (cmd[0] === "plutil" || cmd[0] === "git")
				return { exitCode: cmd[0] === "git" ? 0 : 1, stdout: "", stderr: "" };
			return { exitCode: 0, stdout: '{"hash":"h1"}', stderr: "" };
		};
		const project = testProject({
			root,
			fingerprintCommand: "fp",
			build: { ios: build, android: build },
			...(opts.podsEnv ? { podsEnv: opts.podsEnv } : {}),
			...(opts.podsCache === false ? { podsCache: false as const } : {}),
		});
		const run = () =>
			runLocalBuild({
				exec,
				project,
				platform,
				hash: "h1",
				env: { HOME: "/nope", ...(opts.env ?? {}) },
				log: (l) => logs.push(l),
				...(opts.withPods === false ? {} : { pods: { ...podsDeps, install } }),
				...(opts.compilerCache === false ? { compilerCache: false } : {}),
			});
		return { run, calls, envs, logs };
	}
	const POD = "do-build # pod install";

	test("ios command with pod install → podsInstall runs, outcome logged", async () => {
		const s = podsSetup(POD);
		{
			const r = await s.run();
			expect(r.success ? "ok" : r.error).toBe("ok");
		}
		expect(s.calls).toHaveLength(1);
		expect(s.calls[0]?.framework).toBe("expo");
		expect(s.calls[0]?.env).toBeUndefined();
		expect(s.logs).toContain("pods: restored k1 in 0.8s");
	});

	test("ios.pods.env reaches podsInstall", async () => {
		const s = podsSetup(POD, { podsEnv: ["CI", "SENTRY_*"] });
		await s.run();
		expect(s.calls[0]?.env).toEqual(["CI", "SENTRY_*"]);
	});

	test("pod install sees the compiler-cache env, so React Native wires ccache into the Pods project", async () => {
		const s = podsSetup(POD, { env: { CCACHE_BINARY: "/opt/bin/ccache" } });
		await s.run();
		expect(s.envs[0]).toMatchObject({
			HOME: "/nope",
			USE_CCACHE: "1",
			CCACHE_DIR: "/nope/.warden/ccache",
			CCACHE_BINARY: "/opt/bin/ccache",
		});
	});

	test("compilerCache: false → pod install gets the caller env only", async () => {
		const s = podsSetup(POD, { compilerCache: false });
		await s.run();
		expect(s.envs[0]?.USE_CCACHE).toBeUndefined();
		expect(s.envs[0]?.HOME).toBe("/nope");
	});

	test("ios.pods.cache: false → not called, the build's own pod install runs; says why", async () => {
		const s = podsSetup(POD, { podsCache: false });
		const r = await s.run();
		expect(r.success ? "ok" : r.error).toBe("ok");
		expect(s.calls).toHaveLength(0);
		expect(s.logs).toContain("pods: cache off (ios.pods.cache: false); the build installs pods itself");
	});

	test("not called for android, a command without pod install, WARDEN_PODS_CACHE=0, or no pods dep", async () => {
		for (const s of [
			podsSetup(POD, { platform: "android" }),
			podsSetup("do-build"),
			podsSetup(POD, { env: { WARDEN_PODS_CACHE: "0" } }),
			podsSetup(POD, { withPods: false }),
		]) {
			{
				const r = await s.run();
				expect(r.success ? "ok" : r.error).toBe("ok");
			}
			expect(s.calls).toHaveLength(0);
		}
	});

	test("podsInstall err or throw → warning, build still runs", async () => {
		for (const install of [
			async () => err("boom"),
			async (): Promise<never> => {
				throw new Error("kaboom");
			},
		] as const) {
			const s = podsSetup(POD, { install });
			{
				const r = await s.run();
				expect(r.success ? "ok" : r.error).toBe("ok");
			}
			expect(s.logs.some((l) => l.startsWith("pods: cache skipped"))).toBe(true);
		}
	});

	test("a pods restore that creates ios/ is still the build's own prebuild (key may move)", async () => {
		const root = join(dir, "app");
		const install: LocalPodsDeps["install"] = async () => {
			mkdirSync(join(root, "ios"), { recursive: true });
			return ok({ kind: "hit" as const, key: "k1", mode: "cng" as const, ms: 1 });
		};
		rmSync(root, { recursive: true, force: true });
		mkdirSync(root, { recursive: true });
		let n = 0;
		const exec: Exec = async (cmd) => {
			if (cmd[2]?.startsWith("do-build")) {
				fakeApp(join(root, "ios", "build", SIM));
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			if (cmd[0] === "plutil") return { exitCode: 1, stdout: "", stderr: "" };
			if (cmd[0] === "git") return { exitCode: 0, stdout: "", stderr: "" };
			n++;
			return { exitCode: 0, stdout: JSON.stringify({ hash: n === 1 ? "h1" : "h2" }), stderr: "" };
		};
		const res = await runLocalBuild({
			exec,
			project: testProject({ root, fingerprintCommand: "fp", build: { ios: POD, android: POD } }),
			platform: "ios",
			hash: "h1",
			env: { HOME: "/nope" },
			log: () => {},
			pods: { ...podsDeps, install },
		});
		expect(res.success ? "ok" : res.error).toBe("ok");
	});
});
