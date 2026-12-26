#!/usr/bin/env bun
/**
 * `bun packages/e2e/native/android/scripts/fixtures/build-native-app.ts`: build the native
 * (no React Native, no Compose) app of `native/android/fixtures/native-app` into
 * `native/android/dist-fixture/native-fixture.apk`, without Gradle and without the network:
 *
 *   aapt2 compile+link  res + AndroidManifest.xml (and R.java)
 *   javac               src/**.java + R.java against android.jar
 *   d8                  classes -> classes.dex
 *   zip, zipalign, apksigner  with a debug key generated for the build
 *
 * Intermediates go to a new temporary directory each time, so a build never reads a stale class file.
 * Pure Java, so the APK has no native libraries and installs on any ABI. The SDK is found as `build.ts` finds it.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { bunExec, type Exec, execError } from "@delacour/warden-core/exec";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";
import { findToolchain, type Toolchain } from "../build";
import { aapt2CompileArgv, apksignerArgv, javacArgv, keytoolArgv } from "../build-passkeys";

const ANDROID_DIR = resolve(import.meta.dir, "..", "..");
export const FIXTURE_DIR = join(ANDROID_DIR, "fixtures", "native-app");
export const FIXTURE_OUT = join(ANDROID_DIR, "dist-fixture");
export const FIXTURE_PACKAGE = "nz.co.warden.fixture.nativeapp";
export const FIXTURE_APK = "native-fixture.apk";
const MIN_SDK = 26;
const TARGET_SDK = 35;

/** Every view a run targets: its `resource-id` and its `contentDescription`, deliberately unalike. */
export const FIXTURE_IDS = [
	{ id: "native_count", description: "Counter value" },
	{ id: "native_increment", description: "Increment counter" },
	{ id: "native_input", description: "Message field" },
	{ id: "native_echo", description: "Echoed message" },
] as const;

export type JdkTools = { java: string; keytool: string; env?: Record<string, string> };
export type FixtureTools = { toolchain: Toolchain; jdk: JdkTools; aapt2: string; zipalign: string; apksigner: string };
export type FixturePaths = { out: string; work: string };
export type Step = { argv: readonly string[]; cwd?: string; env?: Record<string, string> };

/**
 * `java` and `keytool` from `$JAVA_HOME/bin` when it holds them, else from `PATH` (`javac` is picked the same way by
 * `findToolchain`). The `d8` and `apksigner` scripts call a bare `java`, so `env` puts that directory first on `PATH`.
 */
export function jdkTools(
	env: Record<string, string | undefined>,
	exists: (path: string) => boolean = existsSync
): JdkTools {
	const bin = env.JAVA_HOME ? join(env.JAVA_HOME, "bin") : undefined;
	if (bin === undefined || !exists(join(bin, "java"))) return { java: "java", keytool: "keytool" };
	const path = env.PATH ? `${bin}:${env.PATH}` : bin;
	return { java: join(bin, "java"), keytool: join(bin, "keytool"), env: { PATH: path } };
}

/** The SDK tools of the build, or why there is no usable SDK. */
export function fixtureTools(env: Record<string, string | undefined>, home: string = homedir()): Result<FixtureTools> {
	const found = findToolchain(env, home);
	if (!found.ok) return err(`Android SDK not usable:\n  ${found.missing.join("\n  ")}`);
	const bin = dirname(found.toolchain.d8);
	return ok({
		toolchain: found.toolchain,
		jdk: jdkTools(env),
		aapt2: join(bin, "aapt2"),
		zipalign: join(bin, "zipalign"),
		apksigner: join(bin, "apksigner"),
	});
}

/** Every build tool is on disk and the JDK runs (`javac`, and the `java` that `d8` / `apksigner` start). */
export async function checkTools(
	tools: FixtureTools,
	exec: Exec,
	exists: (path: string) => boolean = existsSync
): AsyncResult<FixtureTools> {
	const absent = [tools.aapt2, tools.zipalign, tools.apksigner].find((path) => !exists(path));
	if (absent !== undefined) return err(`missing ${absent}: install Android SDK build-tools`);
	const probes = [
		[tools.toolchain.javac, "-version"],
		[tools.jdk.java, "-version"],
		[tools.jdk.keytool, "-help"],
	];
	for (const probe of probes) {
		const result = await exec(probe);
		if (result.exitCode !== 0) {
			return err(`\`${probe[0]}\` does not run: install a JDK (17+), then set JAVA_HOME to it or put its bin on PATH`);
		}
	}
	return ok(tools);
}

/** Resources and manifest into `base.apk` plus `R.java`, then the classes. */
export function compileSteps(tools: FixtureTools, paths: FixturePaths): Step[] {
	const { androidJar, javac } = tools.toolchain;
	const gen = join(paths.work, "gen");
	const resources = join(paths.work, "res.zip");
	const packageDir = FIXTURE_PACKAGE.split(".");
	return [
		{ argv: aapt2CompileArgv(tools.aapt2, join(FIXTURE_DIR, "res"), resources) },
		{
			argv: [
				tools.aapt2,
				"link",
				"-I",
				androidJar,
				"--manifest",
				join(FIXTURE_DIR, "AndroidManifest.xml"),
				"--java",
				gen,
				"--min-sdk-version",
				String(MIN_SDK),
				"--target-sdk-version",
				String(TARGET_SDK),
				"--version-code",
				"1",
				"--version-name",
				"1.0",
				"--debug-mode",
				"-o",
				join(paths.work, "base.apk"),
				resources,
			],
		},
		{
			argv: javacArgv({
				javac,
				androidJar,
				classpath: [],
				out: join(paths.work, "classes"),
				sources: [join(FIXTURE_DIR, "src", ...packageDir, "MainActivity.java"), join(gen, ...packageDir, "R.java")],
			}),
		},
	];
}

/** Dex, zip into the linked APK, align and sign. */
export function packageSteps(tools: FixtureTools, paths: FixturePaths, classFiles: readonly string[]): Step[] {
	const { androidJar, d8 } = tools.toolchain;
	const unsigned = join(paths.work, "base.apk");
	const aligned = join(paths.work, "aligned.apk");
	const keystore = join(paths.work, "debug.keystore");
	const { env, keytool } = tools.jdk;
	return [
		{ argv: [d8, "--min-api", String(MIN_SDK), "--lib", androidJar, "--output", paths.work, ...classFiles], env },
		{ argv: ["zip", "-q", "-j", unsigned, "classes.dex"], cwd: paths.work },
		{ argv: [tools.zipalign, "-f", "-p", "4", unsigned, aligned] },
		{ argv: [keytool, ...keytoolArgv(keystore).slice(1)] },
		{
			argv: apksignerArgv({
				apksigner: tools.apksigner,
				keystore,
				out: join(paths.out, FIXTURE_APK),
				input: aligned,
			}),
			env,
		},
	];
}

async function runSteps(exec: Exec, steps: readonly Step[]): AsyncResult<void> {
	for (const { argv, cwd, env } of steps) {
		const result = await exec(argv, { cwd, env });
		if (result.exitCode !== 0) return err(execError(argv, result));
	}
	return ok(undefined);
}

/** Build the APK into `out`; the APK's path. */
export async function buildFixture(tools: FixtureTools, exec: Exec, out: string = FIXTURE_OUT): AsyncResult<string> {
	const paths = { out, work: await mkdtemp(join(tmpdir(), "warden-native-fixture-")) };
	const classes = join(paths.work, "classes");
	await mkdir(classes);
	await mkdir(out, { recursive: true });
	const compiled = await runSteps(exec, compileSteps(tools, paths));
	if (!compiled.success) return compiled;
	const classFiles = (await readdir(classes, { recursive: true }))
		.filter((file) => file.endsWith(".class"))
		.sort()
		.map((file) => join(classes, file));
	const packaged = await runSteps(exec, packageSteps(tools, paths, classFiles));
	return packaged.success ? ok(join(out, FIXTURE_APK)) : packaged;
}

export async function main(env: Record<string, string | undefined> = process.env): Promise<number> {
	const tools = fixtureTools(env);
	const ready = tools.success ? await checkTools(tools.data, bunExec) : tools;
	const built = ready.success ? await buildFixture(ready.data, bunExec) : ready;
	if (!built.success) {
		console.error(`build-native-app: ${built.error}`);
		return 1;
	}
	console.log(`build-native-app: ${built.data}`);
	return 0;
}

if (import.meta.main) process.exit(await main());
