import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeApp } from "@delacour/warden-core/builds/builds.testing";
import { getInstall, storeArtifact } from "@delacour/warden-core/builds/cache";
import type { ExecResult } from "@delacour/warden-core/exec";
import type { Platform } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { runProgram } from "../command";
import { expectContract } from "../contracts/contracts.testing";
import { OWNER_ENV } from "../simctl.testing";
import { fakeExec, type TestContext, testContext } from "../testing";
import { type AppDeps, createAppCommand } from "./app";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

type Sent = { host: string; path: string };

type Rig = {
	deps: AppDeps;
	ctx: TestContext;
	calls: string[][];
	sent: Sent[];
	run: () => Promise<number>;
	out: () => unknown;
	errors: () => string;
	/** every device command that ran (`simctl` / `adb`) */
	deviceCalls: () => string[];
};

type RigOptions = {
	handlers?: Array<[string, Partial<ExecResult>]>;
	sdk?: string;
	hostResult?: Result<string>;
};

const PLIST: Array<[string, Partial<ExecResult>]> = [
	["plutil -extract CFBundleIdentifier", { stdout: "com.demo\n" }],
	["plutil -extract DTPlatformName", { stdout: "iphonesimulator\n" }],
];

function rig(argv: string[], options: RigOptions = {}): Rig {
	const ctx = testContext(argv);
	ctxs.push(ctx);
	ctx.env = { ...ctx.env, ...OWNER_ENV };
	ctx.os = "darwin";
	const calls: string[][] = [];
	ctx.exec = fakeExec(
		[
			...(options.handlers ?? []),
			...PLIST.map(([k, v]): [string, Partial<ExecResult>] => [
				k,
				options.sdk !== undefined && k.endsWith("DTPlatformName") ? { stdout: options.sdk } : v,
			]),
			["xcrun simctl install", {}],
			["xcrun simctl get_app_container", { stdout: "/c/Demo.app\n" }],
			["unzip", { exitCode: 1 }],
			["adb", { stdout: "Success\npackage:/data/app/base.apk\n" }],
		],
		calls
	);
	const sent: Sent[] = [];
	const deps: AppDeps = {
		pid: 1,
		sleep: async () => {},
		pidAlive: () => false,
		installOnHost: async (_c, lease, path) => {
			sent.push({ host: lease.resource.host, path });
			return options.hostResult ?? ok(`/h/uploads/abc/${path.split("/").at(-1)}`);
		},
	};
	return {
		deps,
		ctx,
		calls,
		sent,
		run: () => createAppCommand(deps).run(ctx),
		out: () => JSON.parse(ctx.stdout.join("\n")),
		errors: () => ctx.stderr.join("\n"),
		deviceCalls: () => calls.map((c) => c.join(" ")).filter((c) => /simctl|adb|devicectl/.test(c)),
	};
}

function app(ctx: TestContext): string {
	const path = join(ctx.cwd, "Demo.app");
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "Info.plist"), "plist");
	return path;
}

function file(ctx: TestContext, name: string): string {
	writeFileSync(join(ctx.cwd, name), "apk");
	return join(ctx.cwd, name);
}

const mine = (ctx: TestContext) => ({ kind: "agent" as const, sessionId: "me", cwd: ctx.cwd });
const theirs = { kind: "agent" as const, sessionId: "someone-else", cwd: "/elsewhere" };

function deviceLease(ctx: TestContext, platform: Platform, id: string, owner = mine(ctx) as typeof theirs) {
	return ctx.db.insertLease({ resource: { kind: "device", platform, id, name: id }, owner, ttlMs: 60_000 }, ctx.now());
}

function hostLease(ctx: TestContext, platform: Platform, id: string, owner = mine(ctx) as typeof theirs) {
	return ctx.db.insertLease(
		{
			resource: { kind: "host-device", host: "mac", remoteLeaseId: "R1", platform, id, name: id },
			owner,
			ttlMs: 60_000,
		},
		ctx.now()
	);
}

describe("warden app install: on this machine", () => {
	test("--udid of the caller's simulator: simctl install of the absolute path, confirmed, one JSON document", async () => {
		const r = rig(["install", "Demo.app/", "--udid", "U1", "--json"]);
		const path = app(r.ctx);
		const lease = deviceLease(r.ctx, "ios", "U1");
		expect(await r.run()).toBe(0);
		expect(r.deviceCalls()).toEqual([`xcrun simctl install U1 ${path}`, "xcrun simctl get_app_container U1 com.demo"]);
		const doc = r.out();
		expect(doc).toEqual({
			schemaVersion: 1,
			appPath: path,
			platform: "ios",
			bundleId: "com.demo",
			leaseId: lease.id,
			deviceId: "U1",
			installed: true,
		});
		expectContract("warden.app.install", doc, {
			name: "local",
			paths: [
				[path, "/work/Demo.app"],
				[lease.id, "L1"],
			],
		});
	});

	test("--lease of an Android lease: adb install -r, the package omitted when no aapt2 can read it", async () => {
		const r = rig([]);
		const path = file(r.ctx, "a.apk");
		const lease = deviceLease(r.ctx, "android", "emulator-5554");
		r.ctx.argv = ["install", path, "--lease", lease.id, "--json"];
		expect(await r.run()).toBe(0);
		expect(r.deviceCalls()).toContain(`adb -s emulator-5554 install -r ${path}`);
		expect(r.out()).toEqual({
			schemaVersion: 1,
			appPath: path,
			platform: "android",
			leaseId: lease.id,
			deviceId: "emulator-5554",
			installed: true,
		});
	});

	test("human output names the app and the device", async () => {
		const r = rig(["install", "Demo.app", "--udid", "U1"]);
		app(r.ctx);
		deviceLease(r.ctx, "ios", "U1");
		expect(await r.run()).toBe(0);
		expect(r.ctx.stdout.join("\n")).toBe("installed Demo.app (com.demo) on U1");
	});

	test("a failed install surfaces its reason and exits 1", async () => {
		const r = rig(["install", "Demo.app", "--udid", "U1"], {
			handlers: [["xcrun simctl install", { exitCode: 2, stderr: "device is not booted" }]],
		});
		app(r.ctx);
		deviceLease(r.ctx, "ios", "U1");
		expect(await r.run()).toBe(1);
		expect(r.errors()).toContain("device is not booted");
	});
});

describe("warden app install: the build `app ensure` recorded", () => {
	const HASH = "abc123def456";

	/** A project whose cached build K `app ensure` installed on U1, with everything on the device still looking like K. */
	async function ensured(): Promise<Rig> {
		const onDevice = testContext([]);
		ctxs.push(onDevice);
		const r = rig(["ensure", "ios", "--udid", "U1"], {
			handlers: [
				["xcrun simctl get_app_container", { stdout: fakeApp(onDevice.cwd) }],
				["plutil -convert json", { stdout: JSON.stringify({ CFBundleVersion: "1", CFBundleExecutable: "App" }) }],
				["sh -c fp ios", { stdout: JSON.stringify({ hash: HASH }) }],
				["git", { exitCode: 128 }],
			],
		});
		const root = join(r.ctx.cwd, "project");
		mkdirSync(root);
		writeFileSync(
			join(r.ctx.cwd, "warden.config.json"),
			JSON.stringify({
				projects: [
					{ name: "demo", root: "project", bundleId: { ios: "com.demo" }, fingerprint: { command: "fp {platform}" } },
				],
			})
		);
		const stored = await storeArtifact({
			store: r.ctx.db,
			env: r.ctx.env,
			projectKey: `path:${realpathSync(root)}`,
			platform: "ios",
			profile: "local",
			hash: HASH,
			artifact: fakeApp(join(r.ctx.cwd, "src")),
			source: "import",
			now: 1,
		});
		if (!stored.success) throw new Error(stored.error);
		deviceLease(r.ctx, "ios", "U1");
		expect(await r.run()).toBe(0);
		expect(getInstall(r.ctx.db, "ios", "U1", "com.demo")).toBeDefined();
		return r;
	}

	const installs = (r: Rig): number => r.deviceCalls().filter((c) => c.startsWith("xcrun simctl install")).length;

	test("is forgotten once another build of the app replaces it, so the next ensure installs K again", async () => {
		const r = await ensured();
		app(r.ctx);
		r.ctx.argv = ["install", "Demo.app", "--udid", "U1"];
		expect(await r.run()).toBe(0);
		expect(getInstall(r.ctx.db, "ios", "U1", "com.demo")).toBeUndefined();
		const before = installs(r);
		r.ctx.argv = ["ensure", "ios", "--udid", "U1"];
		expect(await r.run()).toBe(0);
		expect(installs(r)).toBe(before + 1);
	});
});

describe("warden app install: on a host's device", () => {
	test("the artifact goes to the host's device through the host installer, never to a local simctl / adb", async () => {
		const r = rig(["install", "Demo.app", "--udid", "HU1", "--json"]);
		const path = app(r.ctx);
		const lease = hostLease(r.ctx, "ios", "HU1");
		expect(await r.run()).toBe(0);
		expect(r.sent).toEqual([{ host: "mac", path }]);
		expect(r.deviceCalls()).toEqual([]);
		const doc = r.out();
		expect(doc).toEqual({
			schemaVersion: 1,
			appPath: path,
			platform: "ios",
			bundleId: "com.demo",
			leaseId: lease.id,
			deviceId: "HU1",
			installed: true,
			host: "mac",
			hostPath: "/h/uploads/abc/Demo.app",
		});
		expectContract("warden.app.install", doc, {
			name: "host",
			paths: [
				[path, "/work/Demo.app"],
				[lease.id, "L1"],
			],
		});
	});

	test("off macOS the plist can't be read: the build is sent all the same, without a bundle id", async () => {
		const r = rig(["install", "Demo.app", "--udid", "HU1", "--json"], {
			handlers: [["plutil", { exitCode: 127 }]],
		});
		r.ctx.os = "linux";
		app(r.ctx);
		hostLease(r.ctx, "ios", "HU1");
		expect(await r.run()).toBe(0);
		expect(r.out()).not.toHaveProperty("bundleId");
		expect(r.sent).toHaveLength(1);
	});

	test("the host's refusal is the command's error", async () => {
		const r = rig(["install", "a.apk", "--udid", "emulator-5554"], {
			hostResult: err("mac: install failed: abi_mismatch: …"),
		});
		file(r.ctx, "a.apk");
		hostLease(r.ctx, "android", "emulator-5554");
		expect(await r.run()).toBe(1);
		expect(r.errors()).toContain("abi_mismatch");
	});
});

describe("warden app install: refusals leave every device and host alone", () => {
	async function refused(r: Rig, code: number, message: string): Promise<void> {
		expect(await r.run()).toBe(code);
		expect(r.errors()).toContain(message);
		expect(r.sent).toEqual([]);
		expect(r.deviceCalls()).toEqual([]);
	}

	test("neither or both of --udid and --lease", async () => {
		for (const flags of [[], ["--udid", "U1", "--lease", "x"]]) {
			const r = rig(["install", "Demo.app", ...flags]);
			app(r.ctx);
			await refused(r, 1, "pass exactly one of --udid <udid> or --lease <id>");
		}
	});

	test("an .ipa, a missing file", async () => {
		const ipa = rig(["install", "Demo.ipa", "--udid", "U1"]);
		file(ipa.ctx, "Demo.ipa");
		deviceLease(ipa.ctx, "ios", "U1");
		await refused(ipa, 1, "an .ipa is a physical-device archive");
		await refused(rig(["install", "gone.apk", "--udid", "U1"]), 1, "no such file or directory");
	});

	test("a device nobody leased", async () => {
		const r = rig(["install", "Demo.app", "--udid", "U9"]);
		app(r.ctx);
		await refused(r, 2, "device_not_leased: device U9 is not leased");
	});

	test("someone else's device, by --udid and by --lease", async () => {
		const byUdid = rig(["install", "Demo.app", "--udid", "U1"]);
		app(byUdid.ctx);
		deviceLease(byUdid.ctx, "ios", "U1", theirs);
		await refused(byUdid, 2, "device_foreign: device U1 leased by");

		const byLease = rig([]);
		app(byLease.ctx);
		const lease = deviceLease(byLease.ctx, "ios", "U1", theirs);
		byLease.ctx.argv = ["install", "Demo.app", "--lease", lease.id];
		await refused(byLease, 2, "device_foreign: device U1 leased by");
	});

	test("someone else's host lease", async () => {
		const r = rig([]);
		app(r.ctx);
		const lease = hostLease(r.ctx, "ios", "HU1", theirs);
		r.ctx.argv = ["install", "Demo.app", "--lease", lease.id];
		await refused(r, 2, `device_foreign: lease ${lease.id} is someone else's`);
	});

	test("an unknown lease, a port lease, a hosted device lease", async () => {
		const unknown = rig(["install", "Demo.app", "--lease", "nope"]);
		app(unknown.ctx);
		await refused(unknown, 2, "no device lease nope");

		const port = rig([]);
		app(port.ctx);
		const lease = port.ctx.db.insertLease(
			{ resource: { kind: "port", port: 8081 }, owner: mine(port.ctx), ttlMs: 60_000 },
			port.ctx.now()
		);
		port.ctx.argv = ["install", "Demo.app", "--lease", lease.id];
		await refused(port, 2, `lease ${lease.id} is not a device lease`);
	});

	test("a hosted device lease, by --lease and by --udid", async () => {
		for (const flag of ["--lease", "--udid"]) {
			const r = rig([]);
			app(r.ctx);
			const lease = r.ctx.db.insertLease(
				{
					resource: { kind: "remote-device", platform: "ios", id: "C1", name: "cloud" },
					owner: mine(r.ctx),
					ttlMs: 60_000,
				},
				r.ctx.now()
			);
			r.ctx.argv = ["install", "Demo.app", flag, flag === "--lease" ? lease.id : "C1"];
			await refused(r, 1, `lease ${lease.id} is a hosted device`);
		}
	});

	test("an APK on an iOS lease, local and on a host", async () => {
		for (const insert of [deviceLease, hostLease]) {
			const r = rig(["install", "a.apk", "--udid", "U1"]);
			file(r.ctx, "a.apk");
			insert(r.ctx, "ios", "U1");
			await refused(r, 1, "a.apk is an android app, but U1 is an ios device");
		}
	});

	test("a device build on a simulator, before anything is uploaded", async () => {
		for (const insert of [deviceLease, hostLease]) {
			const r = rig(["install", "Demo.app", "--udid", "U1"], { sdk: "iphoneos\n" });
			app(r.ctx);
			insert(r.ctx, "ios", "U1");
			await refused(r, 1, "Demo.app is built for iphoneos, not the iOS simulator");
		}
	});

	test("on macOS, an .app whose Info.plist has no bundle id", async () => {
		const r = rig(["install", "Demo.app", "--udid", "U1"], { handlers: [["plutil", { exitCode: 1 }]] });
		app(r.ctx);
		hostLease(r.ctx, "ios", "U1");
		await refused(r, 1, "Demo.app: no CFBundleIdentifier in Info.plist");
	});
});

describe("warden app install: a --udid that names several of the caller's leases", () => {
	const serial = "emulator-5554";

	function onHost(ctx: TestContext, host: string, remoteLeaseId: string) {
		return ctx.db.insertLease(
			{
				resource: { kind: "host-device", host, remoteLeaseId, platform: "android", id: serial, name: serial },
				owner: mine(ctx),
				ttlMs: 60_000,
			},
			ctx.now()
		);
	}

	const cases: Array<[string, (ctx: TestContext) => Array<[id: string, where: string]>]> = [
		[
			"here and on a host",
			(ctx) => [
				[deviceLease(ctx, "android", serial).id, "this machine"],
				[onHost(ctx, "mac", "R1").id, "on mac"],
			],
		],
		[
			"on two hosts",
			(ctx) => [
				[onHost(ctx, "mac", "R1").id, "on mac"],
				[onHost(ctx, "linux", "R2").id, "on linux"],
			],
		],
	];

	for (const [name, leases] of cases) {
		test(`${name}: refused as usage, naming each lease, with nothing sent or installed`, async () => {
			for (const argv of [
				["install", "a.apk"],
				["ensure", "android", "--artifact", "a.apk"],
			]) {
				const r = rig([]);
				file(r.ctx, "a.apk");
				const listed = leases(r.ctx).map(([id, where]) => `${id} (${where})`);
				const exit = await runProgram([createAppCommand(r.deps)], ["app", ...argv, "--udid", serial, "--json"], r.ctx);
				expect(exit).toBe(1);
				const doc = r.out() as { error: { code: string; message: string } };
				expect(doc.error.code).toBe("usage");
				expect(doc.error.message).toStartWith(`--udid ${serial} matches several of your leases: `);
				expect(doc.error.message).toEndWith(": pass --lease <id>");
				for (const lease of listed) expect(doc.error.message).toContain(lease);
				expect(r.sent).toEqual([]);
				expect(r.deviceCalls()).toEqual([]);
			}
		});
	}

	test("--lease picks one of them; someone else's lease on the serial does not make it ambiguous", async () => {
		const picked = rig([]);
		file(picked.ctx, "a.apk");
		deviceLease(picked.ctx, "android", serial);
		const lease = onHost(picked.ctx, "mac", "R1");
		picked.ctx.argv = ["install", "a.apk", "--lease", lease.id];
		expect(await picked.run()).toBe(0);
		expect(picked.sent).toHaveLength(1);

		const single = rig(["install", "a.apk", "--udid", serial]);
		file(single.ctx, "a.apk");
		hostLease(single.ctx, "android", serial, theirs);
		deviceLease(single.ctx, "android", serial);
		expect(await single.run()).toBe(0);
		expect(single.sent).toEqual([]);
		expect(single.deviceCalls().length).toBeGreaterThan(0);
	});
});

describe("warden app install --json: the failure envelope", () => {
	async function envelope(r: Rig, argv: string[]): Promise<{ exit: number; doc: unknown }> {
		const exit = await runProgram([createAppCommand(r.deps)], ["app", ...argv, "--json"], r.ctx);
		const doc = r.out();
		expectContract("warden.failure", doc);
		return { exit, doc };
	}

	test("a file that is not an app, the wrong device flags and build flags with --artifact are `usage`", async () => {
		for (const argv of [
			["install", "Demo.ipa", "--udid", "U1"],
			["install", "notes.txt", "--udid", "U1"],
			["install", "Demo.ipa"],
			["ensure", "ios", "--artifact", "Demo.ipa", "--udid", "U1", "--no-build"],
		]) {
			const r = rig([]);
			file(r.ctx, "Demo.ipa");
			file(r.ctx, "notes.txt");
			const { exit, doc } = await envelope(r, argv);
			expect(exit).toBe(1);
			expect(doc).toMatchObject({ ok: false, error: { code: "usage" } });
		}
	});

	test("a lease refusal is `failed`, exit 2, with the lease code leading the message", async () => {
		const r = rig([]);
		app(r.ctx);
		deviceLease(r.ctx, "ios", "U1", theirs);
		const { exit, doc } = await envelope(r, ["install", "Demo.app", "--udid", "U1"]);
		expect(exit).toBe(2);
		expect(doc).toMatchObject({
			error: { code: "failed", message: expect.stringContaining("device_foreign: device U1 leased by") },
		});
	});
});

describe("warden app ensure --artifact", () => {
	test("is app install: the same install and the same document, with no project or config", async () => {
		const r = rig(["ensure", "ios", "--artifact", "Demo.app", "--udid", "U1", "--json"]);
		const path = app(r.ctx);
		const lease = deviceLease(r.ctx, "ios", "U1");
		expect(await r.run()).toBe(0);
		expect(r.out()).toMatchObject({ appPath: path, leaseId: lease.id, installed: true, bundleId: "com.demo" });
		expectContract("warden.app.install", r.out());
	});

	test("a host's device, and the platform may be left out", async () => {
		const r = rig(["ensure", "--artifact", "Demo.app", "--udid", "HU1", "--json"]);
		app(r.ctx);
		hostLease(r.ctx, "ios", "HU1");
		expect(await r.run()).toBe(0);
		expect(r.sent).toHaveLength(1);
	});

	test("a platform that contradicts the artifact is refused", async () => {
		const r = rig(["ensure", "android", "--artifact", "Demo.app", "--udid", "U1"]);
		app(r.ctx);
		deviceLease(r.ctx, "ios", "U1");
		expect(await r.run()).toBe(1);
		expect(r.errors()).toContain("Demo.app is an ios app, not android");
		expect(r.deviceCalls()).toEqual([]);
	});

	test("the flags that pick or build a project's app are refused with it", async () => {
		const flags = [
			["--project", "."],
			["--kind", "dev"],
			["--variant", "e2e"],
			["--bundle-id", "x"],
			["--no-install"],
			["--no-eas"],
			["--no-build"],
			["--install-mode", "clean"],
			["--reset-keychain"],
			["--clean"],
		];
		for (const flag of flags) {
			const r = rig(["ensure", "ios", "--artifact", "Demo.app", "--udid", "U1", ...flag]);
			app(r.ctx);
			deviceLease(r.ctx, "ios", "U1");
			expect(await r.run()).toBe(1);
			expect(r.errors()).toContain(`${flag[0]} can't be combined with --artifact`);
			expect(r.deviceCalls()).toEqual([]);
		}
	});
});
