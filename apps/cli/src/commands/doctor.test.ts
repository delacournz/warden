import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bunExec } from "@delacour/warden-core/exec";
import { MIGRATIONS } from "@delacour/warden-core/store";
import { Chalk } from "chalk";
import { mergeClaudeSettings } from "../hooks/claude-settings";
import { mergeCodexHooks } from "../hooks/codex-hooks";
import type { KvmState } from "../hosts/kvm";
import { fakeHelperDist } from "../npm/helper.testing";
import { packHelper } from "../npm/helper-asset";
import { RULE_MD, SKILL_FILES, SKILL_PATHS } from "../skill";
import { fakeExec, scriptedUi, type TestContext, testContext } from "../testing";
import { makeTgz } from "../update/tar.testing";
import { createDoctorCommand, type DoctorCheck, doctorCommand, groupChecks, installProbe } from "./doctor";
import type { HelperDeps } from "./doctor-helper";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

const ALL_TOOLS = fakeExec([
	["xcrun simctl help", {}],
	["adb version", { stdout: "Android Debug Bridge version 1.0.41" }],
	["emulator -version", { stdout: "Android emulator version 35.1" }],
	["ccache --version", { stdout: "ccache version 4.10" }],
]);

function setup(argv: string[], exec = ALL_TOOLS): TestContext {
	ctx = testContext(argv, { exec });
	ctx.env = { ...ctx.env, PATH: "/usr/bin" };
	return ctx;
}

function checks(c: TestContext): DoctorCheck[] {
	return JSON.parse(c.stdout.join("\n")).checks;
}

function byName(c: TestContext): Record<string, DoctorCheck> {
	return Object.fromEntries(checks(c).map((x) => [x.name, x]));
}

function installEverything(home: string, env: TestContext["env"]): TestContext["env"] {
	const bin = join(home, ".local", "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "warden"), "#!/bin/sh\n");
	chmodSync(join(bin, "warden"), 0o755);
	for (const p of SKILL_PATHS) {
		const file = join(home, ".claude", "skills", "warden", p);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, SKILL_FILES[p]);
	}
	mkdirSync(join(home, ".claude", "rules"), { recursive: true });
	writeFileSync(join(home, ".claude", "rules", "warden.md"), RULE_MD);
	const merged = mergeClaudeSettings({}, "$HOME/.local/bin/warden");
	if (!merged.success) throw new Error(merged.error);
	writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(merged.data.settings));
	return { ...env, PATH: `/usr/bin:${bin}` };
}

describe("warden doctor", () => {
	test("fresh machine: core ok, integrations warn, exit 0", async () => {
		const c = setup(["--json"]);
		expect(await doctorCommand.run(c)).toBe(0);
		const r = byName(c);
		expect(r.home?.status).toBe("ok");
		expect(r.db).toMatchObject({ status: "ok", level: "core" });
		expect(r.db?.detail).toContain(`schema v${MIGRATIONS.length}`);
		expect(r.simctl?.status).toBe("ok");
		expect(r.adb?.status).toBe("ok");
		expect(r.emulator?.status).toBe("ok");
		expect(r.path).toMatchObject({ status: "warn", level: "optional" });
		expect(r["claude-hook"]?.status).toBe("warn");
		expect(r.skill?.status).toBe("warn");
		expect(r.rule?.status).toBe("warn");
		expect(r["stale-leases"]?.status).toBe("ok");
		expect(JSON.parse(c.stdout.join("\n")).ok).toBe(true);
	});

	test("everything installed → all ok", async () => {
		const c = setup(["--json"]);
		c.env = installEverything(c.cwd, c.env);
		const helper = join(c.cwd, "warden-simd");
		writeFileSync(helper, "#!/bin/sh\n");
		writeFileSync(join(c.cwd, "warden-stream"), "#!/bin/sh\n");
		c.env = { ...c.env, WARDEN_SIMD: helper };
		expect(await doctorCommand.run(c)).toBe(0);
		expect(checks(c).filter((x) => x.status !== "ok")).toEqual([]);
		expect(byName(c)["stream-publisher"]?.detail).toContain(join(c.cwd, "warden-stream"));
		expect(byName(c)["sim-helper"]?.detail).toContain(helper);
	});

	test("skill: SKILL.md present but a reference missing → warn naming it", async () => {
		const c = setup(["--json"]);
		c.env = installEverything(c.cwd, c.env);
		rmSync(join(c.cwd, ".claude", "skills", "warden", "references", "ui.md"));
		await doctorCommand.run(c);
		expect(byName(c).skill?.status).toBe("warn");
		expect(byName(c).skill?.detail).toContain("missing references/ui.md");
	});

	test("skill: a differing file → warn outdated", async () => {
		const c = setup(["--json"]);
		c.env = installEverything(c.cwd, c.env);
		writeFileSync(join(c.cwd, ".claude", "skills", "warden", "references", "suites.md"), "old");
		await doctorCommand.run(c);
		expect(byName(c).skill?.status).toBe("warn");
		expect(byName(c).skill?.detail).toContain("outdated references/suites.md");
	});

	test("rule: differs from the embedded copy → warn outdated; absent → warn", async () => {
		const c = setup(["--json"]);
		c.env = installEverything(c.cwd, c.env);
		writeFileSync(join(c.cwd, ".claude", "rules", "warden.md"), "old");
		await doctorCommand.run(c);
		expect(byName(c).rule).toMatchObject({ status: "warn", level: "optional" });
		expect(byName(c).rule?.detail).toContain("outdated");
		rmSync(join(c.cwd, ".claude", "rules", "warden.md"));
		c.stdout.length = 0;
		await doctorCommand.run(c);
		expect(byName(c).rule?.status).toBe("warn");
	});

	test("install: always reported, ok", async () => {
		const c = setup(["--json"]);
		await doctorCommand.run(c);
		expect(byName(c).install).toMatchObject({ status: "ok", level: "optional" });
	});

	test("path: ~/.local/bin off PATH but `warden` resolves elsewhere (npm global bin) → ok", async () => {
		const c = setup(["--json"]);
		c.env = installEverything(c.cwd, c.env);
		const npmBin = join(c.cwd, "npm-prefix", "bin");
		mkdirSync(npmBin, { recursive: true });
		writeFileSync(join(npmBin, "warden"), "#!/bin/sh\n");
		chmodSync(join(npmBin, "warden"), 0o755);
		c.env = { ...c.env, PATH: `/usr/bin:${npmBin}` };
		await doctorCommand.run(c);
		expect(byName(c).path?.status).toBe("ok");
		expect(byName(c).path?.detail).toContain(join(npmBin, "warden"));
	});

	test("codex-hook: not detected → ok; detected without hooks → warn; installed → ok", async () => {
		const c = setup(["--json"]);
		await doctorCommand.run(c);
		expect(byName(c)["codex-hook"]).toMatchObject({ status: "ok", detail: "codex not detected" });
		const codexDir = join(c.cwd, ".codex");
		mkdirSync(codexDir, { recursive: true });
		c.stdout.length = 0;
		await doctorCommand.run(c);
		expect(byName(c)["codex-hook"]?.status).toBe("warn");
		expect(byName(c)["codex-hook"]?.detail).toContain("warden install --codex");
		const merged = mergeCodexHooks(undefined, "$HOME/.local/bin/warden");
		if (!merged.success) throw new Error(merged.error);
		writeFileSync(join(codexDir, "hooks.json"), JSON.stringify(merged.data.settings));
		c.stdout.length = 0;
		await doctorCommand.run(c);
		expect(byName(c)["codex-hook"]).toMatchObject({ status: "ok", detail: join(codexDir, "hooks.json") });
	});

	test("ccache: missing → warn; Podfile.properties checks", async () => {
		const c = setup(["--json"], fakeExec([]));
		await doctorCommand.run(c);
		expect(byName(c).ccache?.status).toBe("warn");
		expect(byName(c).ccache?.detail).toContain("brew install ccache");
		expect(byName(c)["ccache-project"]?.status).toBe("ok");

		const iosDir = join(c.cwd, "ios");
		mkdirSync(iosDir, { recursive: true });
		const props = join(iosDir, "Podfile.properties.json");
		writeFileSync(props, JSON.stringify({ "ios.buildReactNativeFromSource": "true" }));
		c.stdout.length = 0;
		await doctorCommand.run(c);
		const warn = byName(c)["ccache-project"];
		expect(warn?.status).toBe("warn");
		expect(warn?.detail).toContain("ios.ccacheEnabled: true");
		expect(warn?.detail).toContain("buildReactNativeFromSource");

		writeFileSync(props, JSON.stringify({ "apple.ccacheEnabled": "true" }));
		c.stdout.length = 0;
		await doctorCommand.run(c);
		expect(byName(c)["ccache-project"]?.status).toBe("ok");
	});

	test("missing device tools only warn", async () => {
		const c = setup(["--json"], fakeExec([]));
		expect(await doctorCommand.run(c)).toBe(0);
		const r = byName(c);
		expect(r.simctl?.status).toBe("warn");
		expect(r.adb?.status).toBe("warn");
	});

	test("android tools resolve via ANDROID_HOME", async () => {
		const calls: string[][] = [];
		const c = setup(["--json"], fakeExec([["", {}]], calls));
		c.env = { ...c.env, ANDROID_HOME: "/sdk" };
		await doctorCommand.run(c);
		expect(calls.map((x) => x[0])).toContain("/sdk/platform-tools/adb");
		expect(calls.map((x) => x[0])).toContain("/sdk/emulator/emulator");
	});

	test("stale leases are counted", async () => {
		const c = setup(["--json"]);
		c.db.insertLease(
			{ resource: { kind: "port", port: 1 }, owner: { kind: "agent", sessionId: "x", cwd: "/" }, ttlMs: 1 },
			c.now() - 10_000
		);
		await doctorCommand.run(c);
		expect(byName(c)["stale-leases"]).toMatchObject({ status: "warn", detail: "1 stale lease — run `warden gc`" });
	});

	test("unwritable warden home → core failure, exit 1", async () => {
		const c = setup([]);
		const file = join(c.cwd, "not-a-dir");
		writeFileSync(file, "");
		c.env = { ...c.env, WARDEN_HOME: join(file, "sub") };
		expect(await doctorCommand.run(c)).toBe(1);
		expect(c.stdout.join("\n")).toContain("✗ home");
	});

	test("human output uses ✓ / ! marks", async () => {
		const c = setup([]);
		expect(await doctorCommand.run(c)).toBe(0);
		const out = c.stdout.join("\n");
		expect(out).toContain("✓ db");
		expect(out).toContain("! skill");
		expect(out).toContain("! rule");
	});

	test("colour: ✓ green, ! yellow, ✗ red; --json stays plain", async () => {
		const c = setup([]);
		c.ui = { ...scriptedUi(), color: new Chalk({ level: 1 }) };
		const file = join(c.cwd, "not-a-dir");
		writeFileSync(file, "");
		c.env = { ...c.env, WARDEN_HOME: join(file, "sub") };
		await doctorCommand.run(c);
		const out = c.stdout.join("\n");
		expect(out).toContain("\u001b[32m✓\u001b[39m db");
		expect(out).toContain("\u001b[33m!\u001b[39m skill");
		expect(out).toContain("\u001b[31m✗\u001b[39m home");
		c.cleanup();
		const d = setup(["--json"]);
		d.ui = { ...scriptedUi(), color: new Chalk({ level: 1 }) };
		await doctorCommand.run(d);
		expect(d.stdout.join("\n")).not.toContain("\u001b[");
	});

	test("at a terminal: every check has a group, the fix is on its own line, --json gains `hint` beside `detail`", async () => {
		const c = setup([]);
		c.ui = scriptedUi({ rich: true, columns: 120 });
		expect(await doctorCommand.run(c)).toBe(0);
		const out = c.stdout.join("\n");
		expect(out).toMatch(/^Warden\n {2}✓ home/);
		expect(out).toMatch(/\n\nAgents\n/);
		expect(out).not.toContain("\nOther\n");
		expect(out).toMatch(/! rule +→ run `warden install --claude`/);
		expect(c.stderr.at(-1)).toMatch(/^! \d+ warnings · \d+ ok$/);
		c.cleanup();
		const d = setup(["--json"]);
		await doctorCommand.run(d);
		const hook = byName(d)["claude-hook"];
		expect(hook?.hint).toBe("run `warden install --claude`");
		expect(hook?.detail).toEndWith(` — ${hook?.hint}`);
	});

	test("groupChecks: a check no group names is shown last; phones get a line each", () => {
		const row = (name: string, detail = "") => ({ name, level: "optional", status: "ok", detail }) as const;
		const groups = groupChecks([row("brand-new"), row("ios-devices", "A | B")]).filter((g) => g.rows.length > 0);
		expect(groups.map((g) => g.title)).toEqual(["iOS", "Other"]);
		expect(groups[0]?.rows[0]?.detail).toBe("A\nB");
	});

	test("unknown option → commander usage error, exit 1", async () => {
		const c = setup(["--bogus"]);
		expect(await doctorCommand.run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("unknown option '--bogus'");
		expect(c.stdout).toEqual([]);
	});
});

describe("warden doctor on an ssh host: sshd's remote Unix-socket forwards", () => {
	const GRANT =
		'command="/w/warden __host-serve --key SHA256:fp",restrict,port-forwarding ssh-ed25519 AAAAkey warden:m1:me\n';

	function host(sshd: Array<[string, { stdout?: string; exitCode?: number }]>, authorized: string | null = GRANT) {
		const calls: string[][] = [];
		const c = setup(["--json"], fakeExec([...sshd, ["", {}]], calls));
		if (authorized !== null) {
			mkdirSync(join(c.cwd, ".ssh"), { recursive: true });
			writeFileSync(join(c.cwd, ".ssh", "authorized_keys"), authorized);
		}
		return { c, calls };
	}
	const config = (value: string) =>
		`port 22\nallowtcpforwarding yes\nallowstreamlocalforwarding ${value}\nx11forwarding no\n`;

	test("no warden grant in ~/.ssh/authorized_keys: no row, and sshd is not asked", async () => {
		for (const authorized of [null, "ssh-ed25519 AAAAother me@laptop\n"]) {
			const { c, calls } = host([], authorized);
			await doctorCommand.run(c);
			expect(byName(c)["sshd-stream-forward"]).toBeUndefined();
			expect(calls.some((argv) => argv[0]?.endsWith("sshd"))).toBe(false);
		}
	});

	test("yes (sshd's default), all or remote is a warning that names the setting; doctor still exits 0", async () => {
		for (const value of ["yes", "all", "remote"]) {
			const { c } = host([["/usr/sbin/sshd -G", { stdout: config(value) }]]);
			expect(await doctorCommand.run(c)).toBe(0);
			const row = byName(c)["sshd-stream-forward"];
			expect(row).toMatchObject({ status: "warn", level: "optional" });
			expect(row?.detail).toContain(`AllowStreamLocalForwarding is ${value}`);
			expect(row?.detail).toContain("AllowStreamLocalForwarding no");
		}
	});

	test("no or local is ok", async () => {
		for (const value of ["no", "local"]) {
			const { c } = host([["/usr/sbin/sshd -G", { stdout: config(value) }]]);
			await doctorCommand.run(c);
			expect(byName(c)["sshd-stream-forward"]).toMatchObject({
				status: "ok",
				detail: `AllowStreamLocalForwarding ${value}`,
			});
		}
	});

	test("an sshd without -G is asked with -T; one that answers neither is a warning to check by hand", async () => {
		const older = host([
			["/usr/sbin/sshd -G", { exitCode: 1 }],
			["/usr/sbin/sshd -T", { stdout: config("no") }],
		]);
		await doctorCommand.run(older.c);
		expect(byName(older.c)["sshd-stream-forward"]?.status).toBe("ok");
		const unreadable = host([
			["/usr/sbin/sshd -G", { exitCode: 1 }],
			["/usr/sbin/sshd -T", { exitCode: 1 }],
		]);
		expect(await doctorCommand.run(unreadable.c)).toBe(0);
		const row = byName(unreadable.c)["sshd-stream-forward"];
		expect(row?.status).toBe("warn");
		expect(row?.detail).toContain("could not read sshd's configuration");
	});
});

describe("installProbe", () => {
	test("npm global install → names it and the npm upgrade command", () => {
		const probe = installProbe(
			{ channel: "release", version: "0.3.0" },
			"/usr/local/lib/node_modules/@delacour/warden/node_modules/@delacour/warden-linux-x64/bin/warden"
		);
		expect(probe.ok).toBe(true);
		expect(probe.detail).toContain("npm global install of @delacour/warden");
		expect(probe.detail).toContain("npm i -g @delacour/warden@latest");
	});

	test("a copy from npx / bunx → updates from npm", () => {
		expect(installProbe({ channel: "release", version: "0.3.0" }, "/h/.local/bin/warden", "npm").detail).toBe(
			"release binary /h/.local/bin/warden (from npm) — `warden update` upgrades it from @delacour/warden on npm"
		);
	});

	test("standalone builds → channel + `warden update`", () => {
		expect(installProbe({ channel: "release", version: "0.3.0" }, "/h/.local/bin/warden").detail).toBe(
			"release binary /h/.local/bin/warden — `warden update` upgrades it"
		);
		expect(installProbe({ channel: "dev", version: "0.3.0", sourceDir: "/repo" }, "/bin/bun").detail).toBe(
			"running from source /repo — `warden update` builds ~/.local/bin/warden"
		);
	});
});

describe("warden doctor on Linux", () => {
	const linux: HelperDeps = {
		platform: "linux",
		arch: "x64",
		execPath: "/nowhere/warden",
		importDir: "/",
		version: "0.3.0",
		exists: () => false,
		realpath: (path) => path,
		readFile: () => undefined,
	};
	const run = async (helper: HelperDeps, kvm: KvmState) => {
		const c = setup(["--json"]);
		const command = createDoctorCommand({ helper, kvm: () => kvm, fetch: async () => new Response(null) });
		return { code: await command.run(c), rows: byName(c) };
	};

	test("an unusable KVM is a warning naming the fix: this machine may only drive hosts", async () => {
		const { code, rows } = await run(linux, "denied");
		expect(code).toBe(0);
		expect(rows.kvm).toMatchObject({ level: "optional", status: "warn" });
		expect(rows.kvm?.detail).toContain("kvm group");
	});

	test("no stream publisher is information: both live video rows ok, exit 0", async () => {
		const { code, rows } = await run(linux, "ok");
		expect(code).toBe(0);
		expect(rows["stream-publisher"]).toMatchObject({ level: "optional", status: "ok" });
		expect(rows["stream-publisher"]?.detail).toBe(
			"live video is not available on a Linux host yet; screenshots in use"
		);
		expect(rows["stream-capture"]).toMatchObject({ level: "optional", status: "ok" });
	});

	test("a usable KVM is ok, and macOS has no kvm row", async () => {
		expect((await run(linux, "ok")).rows.kvm?.status).toBe("ok");
		expect((await run({ ...linux, platform: "darwin" }, "missing")).rows.kvm).toBeUndefined();
	});
});

describe("warden doctor --fetch-helper", () => {
	const TGZ = makeTgz([{ name: "warden-simd", content: "bin" }]);
	const sha = createHash("sha256").update(TGZ).digest("hex");
	const BASE = "https://example.test/h";
	const helperDeps = (overrides: Partial<HelperDeps> = {}): HelperDeps => ({
		platform: "darwin",
		arch: "arm64",
		execPath: "/nowhere/warden",
		importDir: "/",
		version: "0.3.0",
		exists: () => false,
		realpath: (path) => path,
		readFile: () => undefined,
		...overrides,
	});

	test("downloads into $WARDEN_HOME/simd/<version>, then runs the checks", async () => {
		const asked: string[] = [];
		const extracted: string[] = [];
		const c = setup(["--fetch-helper", "--json"], async (cmd) => {
			if (cmd[0] === "tar") {
				extracted.push(cmd.join(" "));
				return { exitCode: 1, stdout: "", stderr: "tar: stubbed" };
			}
			return { exitCode: 127, stdout: "", stderr: "" };
		});
		c.env = { ...c.env, WARDEN_HELPER_URL: BASE };
		const command = createDoctorCommand({
			helper: helperDeps(),
			fetch: async (url) => {
				asked.push(url);
				return url.endsWith("SHA256SUMS") ? new Response(`${sha}  warden-simd-darwin-arm64.tgz\n`) : new Response(TGZ);
			},
		});
		expect(await command.run(c)).toBe(1);
		expect(asked).toEqual([`${BASE}/SHA256SUMS`, `${BASE}/warden-simd-darwin-arm64.tgz`]);
		expect(extracted).toHaveLength(1);
		expect(c.stderr.join("\n")).toContain("--fetch-helper: ");
		expect(c.stderr.join("\n")).toContain("tar: stubbed");
	});

	test("darwin-x64: refuses without fetching", async () => {
		const c = setup(["--fetch-helper", "--json"]);
		const command = createDoctorCommand({
			helper: helperDeps({ arch: "x64" }),
			fetch: async () => {
				throw new Error("should not fetch");
			},
		});
		expect(await command.run(c)).toBe(1);
		expect(c.stderr.join("\n")).toContain("no helper for darwin-x64 in this version");
	});

	test("success: extracts for real, then the sim-helper row finds it under $WARDEN_HOME/simd/<version>", async () => {
		const dist = join(tmpdir(), `warden-doctor-dist-${process.pid}`);
		const out = join(tmpdir(), `warden-doctor-out-${process.pid}`);
		try {
			fakeHelperDist(dist);
			const packed = await packHelper({ distDir: dist, outDir: out, exec: bunExec });
			if (!packed.success) throw new Error(packed.error);
			const bytes = readFileSync(packed.data.tgz);
			const sums = `${packed.data.sha256}  warden-simd-darwin-arm64.tgz\n`;

			const c = setup(["--fetch-helper", "--json"], async (cmd, opts) =>
				cmd[0] === "tar" ? bunExec(cmd, opts) : { exitCode: 127, stdout: "", stderr: "" }
			);
			c.env = { ...c.env, WARDEN_HELPER_URL: BASE };
			const command = createDoctorCommand({
				helper: helperDeps({
					exists: existsSync,
					readFile: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
				}),
				fetch: async (url) => new Response(url.endsWith("SHA256SUMS") ? sums : bytes),
			});
			expect(await command.run(c)).toBe(0);
			const report = JSON.parse(c.stdout.join("\n"));
			const dir = join(c.env.WARDEN_HOME ?? "", "simd", "0.3.0");
			expect(report.helperFetch).toMatchObject({
				status: "fetched",
				dir,
				url: `${BASE}/warden-simd-darwin-arm64.tgz`,
				release: "version",
				checksum: "published",
			});
			expect(c.stderr.join("\n")).toContain(
				"this build carries no warden-simd checksum: the download was checked against the SHA256SUMS served with it"
			);
			expect(byName(c)["sim-helper"]).toMatchObject({ status: "ok" });
			expect(byName(c)["sim-helper"]?.detail).toContain(join(dir, "warden-simd"));
			expect(byName(c)["sim-helper"]?.detail).toContain("warden-simd 0.1.0, idb 1.1.8");
		} finally {
			rmSync(dist, { recursive: true, force: true });
			rmSync(out, { recursive: true, force: true });
		}
	});

	test("a release build holds the tarball to the sha256 it carries: no SHA256SUMS request, no notice", async () => {
		const dist = join(tmpdir(), `warden-doctor-pinned-dist-${process.pid}`);
		const out = join(tmpdir(), `warden-doctor-pinned-out-${process.pid}`);
		try {
			fakeHelperDist(dist);
			const packed = await packHelper({ distDir: dist, outDir: out, exec: bunExec });
			if (!packed.success) throw new Error(packed.error);
			const bytes = readFileSync(packed.data.tgz);
			const asked: string[] = [];
			const run = async (pinnedHelperSha256: string) => {
				const c = setup(["--fetch-helper", "--json"], async (cmd, opts) =>
					cmd[0] === "tar" ? bunExec(cmd, opts) : { exitCode: 127, stdout: "", stderr: "" }
				);
				const command = createDoctorCommand({
					helper: helperDeps({
						exists: existsSync,
						readFile: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
					}),
					fetch: async (url) => {
						asked.push(url);
						return new Response(bytes);
					},
					pinnedHelperSha256,
				});
				return { code: await command.run(c), c };
			};

			const good = await run(packed.data.sha256);
			expect(good.code).toBe(0);
			expect(asked).toEqual([
				"https://github.com/delacournz/warden/releases/download/v0.3.0/warden-simd-darwin-arm64.tgz",
			]);
			expect(JSON.parse(good.c.stdout.join("\n")).helperFetch).toMatchObject({
				status: "fetched",
				sha256: packed.data.sha256,
				checksum: "embedded",
			});
			expect(good.c.stderr.join("\n")).not.toContain("SHA256SUMS");

			const bad = await run("0".repeat(64));
			expect(bad.code).toBe(1);
			expect(bad.c.stderr.join("\n")).toContain("checksum mismatch");
			expect(bad.c.stderr.join("\n")).toContain("this binary expects");
		} finally {
			rmSync(dist, { recursive: true, force: true });
			rmSync(out, { recursive: true, force: true });
		}
	});

	test("a helper found ahead of $WARDEN_HOME/simd (a source build): nothing fetched, the report says where", async () => {
		const built = "/repo/packages/e2e/native/dist/warden-simd";
		const c = setup(["--fetch-helper", "--json"]);
		const command = createDoctorCommand({
			helper: helperDeps({ importDir: "/repo/packages/e2e/src/driver/ios", exists: (path) => path === built }),
			fetch: async () => {
				throw new Error("should not fetch");
			},
			fallbackToLatest: true,
		});
		await command.run(c);
		const report = JSON.parse(c.stdout.join("\n"));
		expect(report.helperFetch).toEqual({ status: "present", path: built, source: "source-build" });
	});

	test("an unreleased version (dev build): takes the latest release's helper and warns", async () => {
		const LATEST = "https://github.com/delacournz/warden/releases/latest/download";
		const dist = join(tmpdir(), `warden-doctor-latest-dist-${process.pid}`);
		const out = join(tmpdir(), `warden-doctor-latest-out-${process.pid}`);
		try {
			fakeHelperDist(dist);
			const packed = await packHelper({ distDir: dist, outDir: out, exec: bunExec });
			if (!packed.success) throw new Error(packed.error);
			const files: Record<string, string | Uint8Array> = {
				[`${LATEST}/SHA256SUMS`]: `${packed.data.sha256}  warden-simd-darwin-arm64.tgz\n`,
				[`${LATEST}/warden-simd-darwin-arm64.tgz`]: readFileSync(packed.data.tgz),
			};
			const c = setup(["--fetch-helper", "--json"], async (cmd, opts) =>
				cmd[0] === "tar" ? bunExec(cmd, opts) : { exitCode: 127, stdout: "", stderr: "" }
			);
			const command = createDoctorCommand({
				helper: helperDeps({
					exists: existsSync,
					readFile: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
				}),
				fetch: async (url) => {
					const body = files[url];
					return body === undefined ? new Response("", { status: 404 }) : new Response(body);
				},
				fallbackToLatest: true,
			});
			expect(await command.run(c)).toBe(0);
			const report = JSON.parse(c.stdout.join("\n"));
			expect(report.helperFetch).toMatchObject({
				status: "fetched",
				dir: join(c.env.WARDEN_HOME ?? "", "simd", "0.3.0"),
				url: `${LATEST}/warden-simd-darwin-arm64.tgz`,
				release: "latest",
			});
			expect(c.stderr.join("\n")).toContain("no release v0.3.0");
		} finally {
			rmSync(dist, { recursive: true, force: true });
			rmSync(out, { recursive: true, force: true });
		}
	});

	test("a release build never falls back: an unreleased version is an error", async () => {
		const asked: string[] = [];
		const c = setup(["--fetch-helper", "--json"]);
		const command = createDoctorCommand({
			helper: helperDeps(),
			fetch: async (url) => {
				asked.push(url);
				return new Response("", { status: 404 });
			},
		});
		expect(await command.run(c)).toBe(1);
		expect(asked).toEqual(["https://github.com/delacournz/warden/releases/download/v0.3.0/SHA256SUMS"]);
	});
});
