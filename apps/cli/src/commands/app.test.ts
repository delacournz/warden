import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineAbi } from "@delacour/warden-core/builds/android-abi";
import { fakeApp, testProject } from "@delacour/warden-core/builds/builds.testing";
import { getInstall, recordInstall, storeArtifact } from "@delacour/warden-core/builds/cache";
import { combineKey } from "@delacour/warden-core/builds/js-inputs";
import type { ExecResult } from "@delacour/warden-core/exec";
import { expectContract } from "../contracts/contracts.testing";
import { OWNER_ENV } from "../simctl.testing";
import { fakeExec, scriptedUi, type TestContext, testContext } from "../testing";
import { type AppDeps, createAppCommand, ensureAppFor, kindAppInput } from "./app";

let ctx: TestContext | undefined;
let deviceDir: string | undefined;
afterEach(() => {
	ctx?.cleanup();
	if (deviceDir) rmSync(deviceDir, { recursive: true, force: true });
	deviceDir = undefined;
});

/** A real `.app` for `simctl get_app_container` to point at: the installed-app identity check reads its files. */
function installedApp(): string {
	deviceDir = mkdtempSync(join(tmpdir(), "warden-app-device-"));
	return fakeApp(deviceDir);
}

const HASH = "abc123def456";
const deps: AppDeps = { pid: 1, sleep: async () => {}, pidAlive: () => false };

function setup(argv: string[], extra: Array<[string, Partial<ExecResult>]> = [], calls: string[][] = []): TestContext {
	ctx = testContext(argv);
	const root = join(ctx.cwd, "app");
	mkdirSync(root, { recursive: true });
	writeFileSync(
		join(ctx.cwd, "warden.config.json"),
		JSON.stringify({
			projects: [
				{
					name: "demo",
					root: "app",
					bundleId: { ios: "com.demo", android: "com.demo" },
					fingerprint: { command: "fp {platform}" },
				},
			],
		})
	);
	ctx.exec = fakeExec(
		[
			...extra,
			["sh -c fp ios", { stdout: JSON.stringify({ hash: HASH }) }],
			["sh -c fp android", { stdout: `${HASH}ff` }],
			["git", { exitCode: 128 }],
		],
		calls
	);
	ctx.env = { ...ctx.env, ...OWNER_ENV };
	return ctx;
}

async function seed(c: TestContext): Promise<string> {
	const res = await storeArtifact({
		store: c.db,
		env: c.env,
		projectKey: `path:${realpathSync(join(c.cwd, "app"))}`,
		platform: "ios",
		profile: "local",
		hash: HASH,
		artifact: fakeApp(join(c.cwd, "src")),
		source: "import",
		now: 1,
	});
	if (!res.success) throw new Error(res.error);
	return res.data.path;
}

describe("warden app fingerprint (native+js)", () => {
	test("the printed fingerprint is the JS-aware key; native is reported alongside", async () => {
		const c = setup(
			["fingerprint", "ios", "--json"],
			[
				["git ls-files -z -m", { stdout: "" }],
				["git ls-files", { stdout: "? src/a.ts" }],
			]
		);
		mkdirSync(join(c.cwd, "app", "src"), { recursive: true });
		writeFileSync(join(c.cwd, "app", "src", "a.ts"), "export {}");
		writeFileSync(
			join(c.cwd, "warden.config.json"),
			JSON.stringify({
				projects: [
					{
						name: "demo",
						root: "app",
						bundleId: { ios: "com.demo" },
						fingerprint: { command: "fp {platform}", include: "native+js", jsInputs: ["src/**"] },
					},
				],
			})
		);
		expect(await createAppCommand(deps).run(c)).toBe(0);
		const out = JSON.parse(c.stdout.join("\n"));
		expect(out.native).toEqual({ ios: HASH });
		expect(out.fingerprints.ios).toMatch(/^[0-9a-f]{40}$/);
		expect(out.fingerprints.ios).not.toBe(HASH);
	});
});

describe("warden app fingerprint", () => {
	test("both platforms by default, --json, hash logged loudly to stderr", async () => {
		const c = setup(["fingerprint", "--json"]);
		const ui = scriptedUi();
		c.ui = ui;
		expect(await createAppCommand(deps).run(c)).toBe(0);
		const out = JSON.parse(c.stdout.join("\n"));
		expect(out).toMatchObject({ project: "demo", fingerprints: { ios: HASH, android: `${HASH}ff` } });
		expect(ui.events[0]).toBe("spin: fingerprinting ios + android…");
		expect(ui.events).toContain(`log: [warden] ios fingerprint: ${HASH}`);
		expect(ui.events.at(-1)).toBe("stop");
	});

	test("one platform, text output", async () => {
		const c = setup(["fingerprint", "android"]);
		expect(await createAppCommand(deps).run(c)).toBe(0);
		expect(c.stdout.join("\n")).toBe(`android  ${HASH}ff`);
	});

	test("--kind simulator: the native fingerprint the simulator base is keyed on, and its cache hash", async () => {
		const c = setup(["fingerprint", "ios", "--kind", "simulator", "--json"]);
		expect(await createAppCommand(deps).run(c)).toBe(0);
		const out = JSON.parse(c.stdout.join("\n"));
		expect(out.kind).toBe("simulator");
		expect(out.fingerprints.ios).toMatch(/^[0-9a-f]{40}$/);
		expect(out.fingerprints.ios).not.toBe(HASH);
		expect(out.hashes).toEqual({ ios: `${out.fingerprints.ios}:base` });

		const text = setup(["fingerprint", "ios", "--kind", "simulator"]);
		expect(await createAppCommand(deps).run(text)).toBe(0);
		expect(text.stdout.join("\n")).toBe(`ios      ${out.fingerprints.ios}`);
	});

	test("--kind dev / release: the kind's native fingerprint and hash", async () => {
		const c = setup(["fingerprint", "ios", "--kind", "dev", "--json"]);
		expect(await createAppCommand(deps).run(c)).toBe(0);
		const out = JSON.parse(c.stdout.join("\n"));
		expect(out.hashes.ios).toBe(`${out.fingerprints.ios}:dev`);
	});
});

describe("git facts of one command", () => {
	const factsOf = (c: TestContext) => ({ toplevel: c.cwd, commonDir: join(c.cwd, ".git"), branch: "main" });
	const rev = (calls: string[][]) => calls.map((x) => x.join(" ")).filter((line) => line.startsWith("git rev-parse"));

	test("fingerprint reads the project's checkout from the command's git cache", async () => {
		const calls: string[][] = [];
		const c = setup(["fingerprint", "ios", "--json"], [], calls);
		for (const dir of [c.cwd, join(c.cwd, "app"), realpathSync(join(c.cwd, "app"))]) c.git.store(dir, factsOf(c));
		expect(await createAppCommand(deps).run(c)).toBe(0);
		expect(rev(calls)).toEqual([]);
	});

	test("a local build takes its ccache base dir from the same cache", async () => {
		const calls: string[][] = [];
		const c = setup(["ensure", "ios", "--no-install", "--no-eas", "--json"], [], calls);
		c.os = "darwin";
		writeFileSync(
			join(c.cwd, "warden.config.json"),
			JSON.stringify({
				projects: [
					{
						name: "demo",
						root: "app",
						bundleId: { ios: "com.demo" },
						fingerprint: { command: "fp {platform}" },
						build: { ios: "make-ios" },
					},
				],
			})
		);
		const products = join(c.cwd, "app", "ios", "build", "Build", "Products", "Debug-iphonesimulator");
		const recorded = c.exec;
		c.exec = async (cmd, opts) => {
			if (cmd.join(" ") !== "sh -c make-ios") return recorded(cmd, opts);
			fakeApp(products, "Built.app");
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		for (const dir of [c.cwd, join(c.cwd, "app"), realpathSync(join(c.cwd, "app"))]) c.git.store(dir, factsOf(c));
		expect(await createAppCommand(deps).run(c)).toBe(0);
		expect(JSON.parse(c.stdout.join("\n")).source).toBe("build");
		const built = JSON.parse(c.stdout.join("\n"));
		expectContract("warden.app.ensure", built, {
			name: "build",
			paths: [[built.appPath, "/warden-home/builds/ios/abc123def456/Built.app"]],
		});
		expect(rev(calls)).toEqual([]);
	});
});

describe("warden app ensure", () => {
	test("--kind with --variant is refused before anything is built", async () => {
		const calls: string[][] = [];
		const c = setup(["ensure", "ios", "--no-install", "--kind", "simulator", "--variant", "dev"], [], calls);
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("--kind and --variant can't be combined");
		expect(calls.some((cmd) => cmd.includes("make-ios"))).toBe(false);
	});

	test("--kind takes dev, simulator or release only", async () => {
		const c = setup(["ensure", "ios", "--no-install", "--kind", "debug"]);
		expect(await createAppCommand(deps).run(c)).not.toBe(0);
	});

	test("--udid: cache hit → simctl install, then installed on the second run", async () => {
		const calls: string[][] = [];
		const c = setup(
			["ensure", "ios", "--udid", "U1", "--json"],
			[
				["xcrun simctl install U1", {}],
				["xcrun simctl get_app_container U1 com.demo", { stdout: installedApp() }],
				["plutil -convert json", { stdout: JSON.stringify({ CFBundleVersion: "1", CFBundleExecutable: "App" }) }],
			],
			calls
		);
		const path = await seed(c);
		const cmd = createAppCommand(deps);
		expect(await cmd.run(c)).toBe(0);
		// the kind-less build is the dev build: found at its old key, ensured and installed under the dev kind's
		expectContract("warden.app.ensure", JSON.parse(c.stdout.join("\n")), {
			name: "cache-dev",
			paths: [[path, "/warden-home/builds/ios/demo.app"]],
		});
		expect(JSON.parse(c.stdout.join("\n"))).toEqual({
			schemaVersion: 1,
			appPath: path,
			hash: `${HASH}:dev`,
			source: "cache",
			installed: true,
			kind: "dev",
			requestedKind: "dev",
		});
		expect(getInstall(c.db, "ios", "U1", "com.demo")?.hash).toBe(`${HASH}:dev`);

		c.stdout.length = 0;
		calls.length = 0;
		expect(await cmd.run(c)).toBe(0);
		expect(JSON.parse(c.stdout.join("\n")).source).toBe("installed");
		expect(calls.some((cmdline) => cmdline.join(" ").startsWith("xcrun simctl install"))).toBe(false);
	});

	test("--install-mode reinstall: uninstalls then installs although the device is already at the hash", async () => {
		const calls: string[][] = [];
		const c = setup(["ensure", "ios", "--udid", "U1", "--install-mode", "reinstall", "--json"], [], calls);
		const base = c.exec;
		let present = true;
		c.exec = async (cmd, opts) => {
			const joined = cmd.join(" ");
			if (!joined.startsWith("xcrun simctl")) return base(cmd, opts);
			calls.push([...cmd]);
			present = joined.startsWith("xcrun simctl install") || (present && !joined.includes("uninstall"));
			const probe = joined.startsWith("xcrun simctl get_app_container");
			return { exitCode: probe && !present ? 1 : 0, stdout: probe ? "/x" : "", stderr: "" };
		};
		await seed(c);
		recordInstall(c.db, { platform: "ios", deviceId: "U1", bundleId: "com.demo", hash: HASH, installedAt: 1 });
		expect(await createAppCommand(deps).run(c)).toBe(0);
		expect(JSON.parse(c.stdout.join("\n")).source).toBe("cache");
		const verbs = calls.map((x) => x.join(" ")).filter((x) => /simctl (un)?install/.test(x));
		expect(verbs).toEqual(["xcrun simctl uninstall U1 com.demo", expect.stringContaining("xcrun simctl install U1")]);
	});

	test("deprecated --clean still means --install-mode reinstall", async () => {
		const c = setup(["ensure", "ios", "--no-install", "--clean"]);
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("--install-mode needs a device");
	});

	test("--install-mode with --no-install is an error", async () => {
		const c = setup(["ensure", "ios", "--no-install", "--install-mode", "clean"]);
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("--install-mode needs a device");
	});

	test("--reset-keychain without --install-mode is an error", async () => {
		const c = setup(["ensure", "ios", "--udid", "U1", "--reset-keychain"]);
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("--reset-keychain needs --install-mode");
	});

	test("no --udid/--lease → the caller's single leased device", async () => {
		const c = setup(
			["ensure", "ios", "--json"],
			[
				["xcrun simctl install U7", {}],
				["xcrun simctl get_app_container U7", { stdout: "/x" }],
			]
		);
		await seed(c);
		c.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "U7", name: "warden-iphone-17-7" },
				owner: { kind: "agent", sessionId: "me", cwd: c.cwd },
				ttlMs: 60_000,
			},
			c.now()
		);
		expect(await createAppCommand(deps).run(c)).toBe(0);
		expect(getInstall(c.db, "ios", "U7", "com.demo")).toBeDefined();
	});

	test("--lease id resolves the device", async () => {
		const c = setup(
			["ensure", "ios"],
			[
				["xcrun simctl install U9", {}],
				["xcrun simctl get_app_container U9", { stdout: "/x" }],
			]
		);
		await seed(c);
		const lease = c.db.insertLease(
			{
				resource: { kind: "device", platform: "ios", id: "U9", name: "n" },
				owner: { kind: "agent", sessionId: "someone", cwd: "/" },
				ttlMs: 60_000,
			},
			c.now()
		);
		c.argv = ["ensure", "ios", "--lease", lease.id];
		expect(await createAppCommand(deps).run(c)).toBe(0);
		expect(c.stdout.join("\n")).toContain("installed on U9");
	});

	test("no device leased and no flags → exit 1 with a hint", async () => {
		const c = setup(["ensure", "ios"]);
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("warden claim ios");
	});

	test("--no-install --no-eas --no-build on a miss → exit 1, nothing built", async () => {
		const calls: string[][] = [];
		const c = setup(["ensure", "ios", "--no-install", "--no-eas", "--no-build"], [], calls);
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain(`no build for fingerprint ${HASH}`);
		expect(calls.some((cmdline) => cmdline.includes("eas-cli"))).toBe(false);
	});

	test("iOS on linux, nothing cached → exit 1 naming macOS, no local build run", async () => {
		const calls: string[][] = [];
		const c = setup(["ensure", "ios", "--no-install", "--no-eas"], [], calls);
		c.os = "linux";
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("local iOS build needs macOS");
		expect(calls.some((cmdline) => cmdline.join(" ").includes("run:ios"))).toBe(false);
	});

	for (const kind of ["simulator", "release", "dev"]) {
		test(`iOS --kind ${kind} on linux → exit 1 naming macOS, nothing built or bundled`, async () => {
			const calls: string[][] = [];
			const gitLsFiles: Array<[string, Partial<ExecResult>]> = [
				["git ls-files -z -m", { stdout: "" }],
				["git ls-files", { stdout: "? index.js\0" }],
			];
			const c = setup(["ensure", "ios", "--no-install", "--no-eas", "--kind", kind], gitLsFiles, calls);
			writeFileSync(join(c.cwd, "app", "index.js"), "");
			c.os = "linux";
			expect(await createAppCommand(deps).run(c)).toBe(1);
			expect(c.stderr.join("\n")).toContain("local iOS build needs macOS");
			const ran = calls.map((cmdline) => cmdline.join(" "));
			expect(ran.filter((line) => /run:ios|xcodebuild|hermesc|expo export|bundle/.test(line))).toEqual([]);
		});
	}

	test("unknown subcommand / bad platform / unknown option → exit 1", async () => {
		const c = setup(["nope"]);
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("unknown command 'nope'");
		c.argv = ["ensure", "windows"];
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain('unknown platform "windows"');
		c.argv = ["ensure", "ios", "--bogus"];
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("unknown option '--bogus'");
	});

	test("no platform in a terminal → asks; spinner covers the ensure", async () => {
		const c = setup(
			["ensure", "--udid", "U1", "--json"],
			[
				["xcrun simctl install U1", {}],
				["xcrun simctl get_app_container U1 com.demo", { stdout: "/x" }],
			]
		);
		await seed(c);
		const ui = scriptedUi({ interactive: true, select: ["ios"] });
		c.ui = ui;
		expect(await createAppCommand(deps).run(c)).toBe(0);
		expect(ui.events[0]).toBe("select: Which platform?");
		expect(ui.events[1]).toBe("spin: ensuring the ios app…");
		expect(ui.events.slice(-2)).toEqual(["ok: ios app ready (cache)", "stop"]);
		expect(JSON.parse(c.stdout.join("\n")).source).toBe("cache");
	});

	test("no platform, not a terminal → exit 1", async () => {
		const c = setup(["ensure", "--no-install"]);
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("missing platform");
	});

	test("--project that is not a directory → one clear error, nothing spawned", async () => {
		const calls: string[][] = [];
		const c = setup(["ensure", "ios", "--no-install", "--project", "apps/nope"], [], calls);
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain(
			`--project apps/nope: no such directory ${join(c.cwd, "apps/nope")} (cwd ${c.cwd})`
		);
		expect(calls).toEqual([]);
		c.argv = ["fingerprint", "ios", "--project", "apps/nope"];
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(calls).toEqual([]);
	});
});

describe("one dev build per fingerprint", () => {
	/** every spawn that would build: anything run through `sh -c` but the fingerprint */
	const builds = (calls: string[][]) =>
		calls.filter((cmd) => cmd[0] === "sh" && cmd[1] === "-c" && !cmd[2]?.startsWith("fp "));

	test("app ensure --kind dev warms what a kind-less ensure (warden dev) reads: no second build", async () => {
		const calls: string[][] = [];
		const c = setup(["ensure", "ios", "--no-install", "--no-eas", "--kind", "dev", "--json"], [], calls);
		const root = realpathSync(join(c.cwd, "app"));
		const devApp = await storeArtifact({
			store: c.db,
			env: c.env,
			projectKey: `path:${root}`,
			platform: "ios",
			profile: "local:dev",
			hash: `${HASH}:dev`,
			artifact: fakeApp(join(c.cwd, "src")),
			source: "build",
			layout: { dir: join(c.cwd, "dev-dir"), kind: "dev" },
			now: 1,
		});
		if (!devApp.success) throw new Error(devApp.error);
		const cmd = createAppCommand(deps);
		expect(await cmd.run(c)).toBe(0);
		expect(JSON.parse(c.stdout.join("\n"))).toMatchObject({ hash: `${HASH}:dev`, source: "cache" });

		c.stdout.length = 0;
		c.argv = ["ensure", "ios", "--no-install", "--no-eas", "--json"];
		expect(await cmd.run(c)).toBe(0);
		expect(JSON.parse(c.stdout.join("\n"))).toMatchObject({
			appPath: devApp.data.path,
			hash: `${HASH}:dev`,
			source: "cache",
			kind: "dev",
		});
		expect(builds(calls)).toEqual([]);
	});

	test("a build cached under the old kind-less key still hits, for both, and is installed once", async () => {
		const calls: string[][] = [];
		const c = setup(
			["ensure", "ios", "--udid", "U1", "--no-eas", "--no-build", "--json"],
			[
				["xcrun simctl install U1", {}],
				["xcrun simctl get_app_container U1 com.demo", { stdout: installedApp() }],
				["plutil -convert json", { stdout: JSON.stringify({ CFBundleVersion: "1", CFBundleExecutable: "App" }) }],
			],
			calls
		);
		const path = await seed(c);
		recordInstall(c.db, { platform: "ios", deviceId: "U1", bundleId: "com.demo", hash: HASH, installedAt: 1 });
		const cmd = createAppCommand(deps);
		expect(await cmd.run(c)).toBe(0);
		expect(JSON.parse(c.stdout.join("\n"))).toMatchObject({ appPath: path, hash: `${HASH}:dev`, source: "installed" });

		c.stdout.length = 0;
		c.argv = ["ensure", "ios", "--udid", "U1", "--no-eas", "--no-build", "--kind", "dev", "--json"];
		expect(await cmd.run(c)).toBe(0);
		expect(JSON.parse(c.stdout.join("\n"))).toMatchObject({ hash: `${HASH}:dev`, source: "installed" });
		expect(calls.some((x) => x.join(" ").startsWith("xcrun simctl install"))).toBe(false);
		expect(builds(calls)).toEqual([]);
	});
});

describe("warden app ensure on a physical iPhone", () => {
	const IPHONE = "00008140-000A0B0C0D0E0F10";

	test("--kind simulator is refused with the way out; nothing is built or installed", async () => {
		const calls: string[][] = [];
		const c = setup(["ensure", "ios", "--udid", IPHONE, "--kind", "simulator"], [], calls);
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("simulator kind is not supported on a physical iPhone");
		expect(calls.some((cmd) => cmd.includes("devicectl") || cmd.includes("xcodebuild") || cmd.includes("simctl"))).toBe(
			false
		);
	});

	test("--variant builds are simulator builds: refused on a phone", async () => {
		const c = setup(["ensure", "ios", "--udid", IPHONE, "--variant", "dev"]);
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("use --kind release");
	});

	test("an iPhone build is keyed on the env team: the dev kind misses at <fp>:device-<team>:dev", async () => {
		const calls: string[][] = [];
		const c = setup(["ensure", "ios", "--udid", IPHONE, "--kind", "dev", "--no-build", "--no-eas"], [], calls);
		c.env = { ...c.env, WARDEN_IOS_TEAM_ID: "ABCDE12345" };
		expect(await createAppCommand(deps).run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain(`${HASH}:device-ABCDE12345:dev`);
	});

	test("kindAppInput carries the team from warden.config.ts only for an iPhone", () => {
		const base = { project: testProject(), projectKey: "k" };
		const owner = { kind: "user", pid: 1, cwd: "/repo" } as const;
		const c = testContext([], { env: { HOME: "/h" } });
		writeFileSync(join(c.cwd, "warden.config.json"), JSON.stringify({ ios: { teamId: "ABCDE12345" }, e2e: {} }));
		const phone = kindAppInput(c, deps, owner, "ios", base, "release", { eas: false, build: true, physical: true });
		const sim = kindAppInput(c, deps, owner, "ios", base, "release", { eas: false, build: true });
		expect(phone.configTeamId).toBe("ABCDE12345");
		expect(phone.physical).toBe(true);
		expect(sim.configTeamId).toBeUndefined();
		c.cleanup();
	});
});

describe("kindAppInput bundle env", () => {
	const project = { project: testProject(), projectKey: "k" };
	const owner = { kind: "user", pid: 1, cwd: "/repo" } as const;
	const bundleEnv = { EXPO_PUBLIC_API: "http://fake" };
	const input = (kind: "dev" | "simulator" | "release") => {
		const c = testContext([], { env: { HOME: "/h", EXPO_PUBLIC_API: "http://real" } });
		return kindAppInput(c, deps, owner, "ios", project, kind, { eas: false, build: true, bundleEnv }).env;
	};

	test("the kinds that bundle JS take it over the process env", () => {
		expect(input("simulator")).toEqual({ HOME: "/h", EXPO_PUBLIC_API: "http://fake" });
		expect(input("release")).toEqual({ HOME: "/h", EXPO_PUBLIC_API: "http://fake" });
	});

	test("dev ignores it: Metro bundles with its own env", () => {
		expect(input("dev")).toEqual({ HOME: "/h", EXPO_PUBLIC_API: "http://real" });
	});
});

describe("Android for a host's ABI (WDN-RHB)", () => {
	test("ensureAppFor with WARDEN_ANDROID_ABI on the ctx env: the key is salted and Gradle gets the ABI", async () => {
		const c = setup([]);
		const other = machineAbi(process.arch) === "arm64-v8a" ? "x86_64" : "arm64-v8a";
		const root = join(c.cwd, "app");
		const inner = c.exec;
		const gradleEnv: Array<string | undefined> = [];
		c.exec = async (cmd, opts) => {
			if (cmd[0] === "sh" && cmd[2]?.includes("gradlew")) {
				gradleEnv.push(opts?.env?.WARDEN_ANDROID_ABI);
				const out = join(root, "android", "app", "build", "outputs", "apk", "debug");
				mkdirSync(out, { recursive: true });
				writeFileSync(join(out, "app-debug.apk"), "apk");
				return { exitCode: 0, stdout: "", stderr: "" };
			}
			return inner(cmd, opts);
		};
		const hostCtx = { ...c, env: { ...c.env, WARDEN_ANDROID_ABI: other } };
		const owner = { kind: "agent", sessionId: "me", cwd: c.cwd } as const;
		const r = await ensureAppFor(hostCtx, deps, owner, "android", undefined, { eas: false, build: true });
		if (!r.success) throw new Error(r.error);
		expect(r.data.hash).toBe(`${combineKey(`${HASH}ff`, `abi:${other}`)}:dev`);
		expect(gradleEnv).toEqual([other]);
		expect(c.env.WARDEN_ANDROID_ABI).toBeUndefined();
	});
});
