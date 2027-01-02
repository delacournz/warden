import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { isLeaseAlive, processAlive } from "@delacour/warden-core/liveness";
import { androidTools } from "@delacour/warden-core/providers/android";
import { MIGRATIONS, wardenHome } from "@delacour/warden-core/store";
import { type HelperLocation, locateHelper } from "@delacour/warden-e2e/driver/ios/locate-helper";
import { ok, type Result } from "@delacour/warden-types/result";
import { type Command, defineCommand } from "../command";
import type { CommandContext } from "../context";
import { type DoctorGroup, emitDoctor, whileChecking } from "../doctor-report";
import { codexDetected } from "../hooks/agents";
import { hasWardenHook } from "../hooks/claude-settings";
import { codexConfigPath, codexHooksPath, codexTomlHasWardenHook } from "../hooks/codex-hooks";
import { errorMessage } from "../hooks/json";
import { type KvmState, kvmReport, kvmState } from "../hosts/kvm";
import { NPM_PACKAGE } from "../npm/platforms";
import { reportError, warn } from "../output";
import { RULE_MD, staleSkillFiles } from "../skill";
import { streamReport } from "../stream/report";
import { type BuildInfo, currentBuild } from "../update/build-info";
import { type FetchedHelper, fetchHelper, tarExtractHelper } from "../update/fetch-helper";
import { type InstallOrigin, installOrigin } from "../update/install-origin";
import type { Fetch } from "../update/npm-registry";
import { describePackageInstall, detectPackageInstall, upgradeCommand } from "../update/package-install";
import { type HelperDeps, helperChecks, realHelperDeps, streamPublisherChecks } from "./doctor-helper";
import type { LeaseDoctorDeps } from "./doctor-leases";
import { PHONE_SEPARATOR, physicalChecks } from "./doctor-physical";
import { SSHD_STREAM_FORWARD, sshdChecks } from "./doctor-sshd";
import { xcodeChecks } from "./doctor-xcode";

export type CheckStatus = "ok" | "warn" | "fail";
/** core failures make doctor exit 1; optional ones only warn */
export type CheckLevel = "core" | "optional";
/** `hint`: what to do about a row that is not ok. `detail` says it too, for readers that only know `detail`. */
export type DoctorCheck = { name: string; level: CheckLevel; status: CheckStatus; detail: string; hint?: string };

type Probe = { ok: true; detail: string } | { ok: false; detail: string; hint?: string };

const needs = (what: string, hint: string): Probe => ({ ok: false, detail: `${what} — ${hint}`, hint });

function check(name: string, level: CheckLevel, probe: Probe): DoctorCheck {
	const status: CheckStatus = probe.ok ? "ok" : level === "core" ? "fail" : "warn";
	return { name, level, status, detail: probe.detail, ...(!probe.ok && probe.hint ? { hint: probe.hint } : {}) };
}

function attempt(fn: () => Probe): Probe {
	try {
		return fn();
	} catch (error) {
		return { ok: false, detail: errorMessage(error) };
	}
}

function homeWritable(dir: string): Probe {
	return attempt(() => {
		mkdirSync(dir, { recursive: true });
		const probe = join(dir, `.doctor-${process.pid}`);
		writeFileSync(probe, "");
		rmSync(probe);
		return { ok: true, detail: dir };
	});
}

function dbSchema(ctx: CommandContext): Probe {
	return attempt(() => {
		const row = ctx.store().db.query<{ user_version: number }, []>("PRAGMA user_version").get();
		const version = row?.user_version ?? 0;
		if (version > MIGRATIONS.length) {
			return needs(`schema v${version} is newer than this warden (v${MIGRATIONS.length})`, "upgrade: `warden update`");
		}
		return { ok: true, detail: `schema v${version}` };
	});
}

/** `found` replaces the first line the tool prints, for one that prints no version. */
async function tool(
	ctx: CommandContext,
	cmd: string[],
	missing: { detail: string; hint: string },
	found?: string
): Promise<Probe> {
	try {
		const result = await ctx.exec(cmd, { timeoutMs: 10_000 });
		if (result.exitCode !== 0) return { ok: false, ...missing };
		if (found !== undefined) return { ok: true, detail: found };
		const first = result.stdout.trim().split("\n")[0] ?? "";
		return { ok: true, detail: first || cmd.join(" ") };
	} catch {
		return { ok: false, ...missing };
	}
}

function executable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Hooks run `$HOME/.local/bin/warden`; the shell may find `warden` there or elsewhere (e.g. an npm global bin). */
function onPath(ctx: CommandContext, home: string): Probe {
	const bin = join(home, ".local", "bin");
	const binary = join(bin, "warden");
	if (!executable(binary)) return needs(`${binary} missing`, "run `warden install` (hooks call it)");
	return attempt(() => {
		const dirs = (ctx.env.PATH ?? "").split(delimiter).filter(Boolean);
		if (dirs.includes(bin)) return { ok: true, detail: binary };
		const other = dirs.map((dir) => join(dir, "warden")).find(executable);
		return other
			? { ok: true, detail: `${binary} (hooks); \`warden\` on PATH → ${other}` }
			: { ok: false, detail: `${bin} is not on PATH (hooks still work: they use $HOME/.local/bin/warden)` };
	});
}

/** How this warden was installed and how it upgrades. Informational: always ok. */
export function installProbe(build: BuildInfo, execPath: string, origin?: InstallOrigin): Probe {
	if (build.channel === "dev") {
		return {
			ok: true,
			detail: `running from source ${build.sourceDir} — \`warden update\` builds ~/.local/bin/warden`,
		};
	}
	const managed = detectPackageInstall(execPath);
	if (managed) return { ok: true, detail: `${describePackageInstall(managed)} — upgrade: ${upgradeCommand(managed)}` };
	if (origin === "npm") {
		return {
			ok: true,
			detail: `${build.channel} binary ${execPath} (from npm) — \`warden update\` upgrades it from ${NPM_PACKAGE} on npm`,
		};
	}
	return { ok: true, detail: `${build.channel} binary ${execPath} — \`warden update\` upgrades it` };
}

function claudeHook(home: string): Probe {
	const path = join(home, ".claude", "settings.json");
	return attempt(() => {
		const settings: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
		const missing = (["session-end"] as const).filter((name) => !hasWardenHook(settings, name));
		return missing.length === 0
			? { ok: true, detail: path }
			: needs(`missing warden hook ${missing.join(", ")}`, INSTALL_HINT);
	});
}

/** Codex: optional — only checked when Codex is detected; hooks may live in hooks.json or config.toml. */
function codexHook(ctx: CommandContext): Probe {
	if (!codexDetected(ctx.env)) return { ok: true, detail: "codex not detected" };
	const path = codexHooksPath(ctx.env);
	const configPath = codexConfigPath(ctx.env);
	if (!path || !configPath) return { ok: false, detail: "$HOME / $CODEX_HOME not set" };
	return attempt(() => {
		const hooks: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
		const toml = existsSync(configPath) ? readFileSync(configPath, "utf8") : undefined;
		const missing = (["session-end"] as const).filter(
			(name) => !hasWardenHook(hooks, name) && !codexTomlHasWardenHook(toml, name)
		);
		return missing.length === 0
			? { ok: true, detail: path }
			: needs(`missing warden hook ${missing.join(", ")}`, "run `warden install --codex`");
	});
}

const INSTALL_HINT = "run `warden install --claude`";

/** The skill folder under `~/.claude/skills/warden`: every embedded file present and current. */
function skillProbe(home: string): Probe {
	const dir = join(home, ".claude", "skills", "warden");
	if (!existsSync(join(dir, "SKILL.md"))) return { ok: false, detail: INSTALL_HINT, hint: INSTALL_HINT };
	const { missing, outdated } = staleSkillFiles(dir);
	if (missing.length === 0 && outdated.length === 0) return { ok: true, detail: dir };
	const parts = [
		...(missing.length > 0 ? [`missing ${missing.join(", ")}`] : []),
		...(outdated.length > 0 ? [`outdated ${outdated.join(", ")}`] : []),
	];
	return needs(parts.join("; "), INSTALL_HINT);
}

/** `~/.claude/rules/warden.md` matches the embedded rule. */
function ruleProbe(home: string): Probe {
	const path = join(home, ".claude", "rules", "warden.md");
	if (!existsSync(path)) return { ok: false, detail: INSTALL_HINT, hint: INSTALL_HINT };
	return readFileSync(path, "utf8") === RULE_MD ? { ok: true, detail: path } : needs("outdated", INSTALL_HINT);
}

function staleLeases(ctx: CommandContext): Probe {
	return attempt(() => {
		const now = ctx.now();
		const leases = ctx.store().listLeases();
		const stale = leases.filter((l) => !isLeaseAlive(l, now, processAlive)).length;
		if (stale === 0) return { ok: true, detail: `${leases.length} active` };
		return needs(`${stale} stale lease${stale === 1 ? "" : "s"}`, "run `warden gc`");
	});
}

/**
 * Expo iOS project in the cwd: native builds are only worth caching with ccache enabled in the Podfile
 * properties, and React Native built from source defeats it. Not an Expo iOS project → ok.
 */
export function ccacheProject(cwd: string): Probe {
	const path = join(cwd, "ios", "Podfile.properties.json");
	if (!existsSync(path)) return { ok: true, detail: "no ios/Podfile.properties.json here" };
	return attempt(() => {
		const props: unknown = JSON.parse(readFileSync(path, "utf8"));
		const get = (key: string): unknown =>
			typeof props === "object" && props !== null ? Reflect.get(props, key) : undefined;
		const problems: string[] = [];
		if (get("apple.ccacheEnabled") !== "true") {
			problems.push('"apple.ccacheEnabled" is not "true" — set expo-build-properties `ios.ccacheEnabled: true`');
		}
		if (get("ios.buildReactNativeFromSource") === "true") {
			problems.push('"ios.buildReactNativeFromSource" is "true" — rebuilds React Native every cache miss');
		}
		return problems.length === 0 ? { ok: true, detail: path } : { ok: false, detail: problems.join("; ") };
	});
}

const CCACHE_HINT = "`brew install ccache` to speed up native iOS cache-miss builds";

const noAndroidTool = (path: string) => ({
	detail: `${path} not found (set ANDROID_HOME) — Android disabled`,
	hint: "set ANDROID_HOME",
});

export async function runChecks(
	ctx: CommandContext,
	helper: HelperDeps = realHelperDeps(),
	kvm: () => KvmState = kvmState
): Promise<DoctorCheck[]> {
	const home = ctx.env.HOME ?? "";
	const { adb, emulator } = androidTools(ctx.env);
	const [simctl, adbProbe, emulatorProbe, ccache, simHelper, xcode, physical, sshd] = await Promise.all([
		tool(
			ctx,
			["xcrun", "simctl", "help"],
			{ detail: "xcrun simctl not available (install Xcode) — iOS disabled", hint: "install Xcode" },
			"xcrun simctl available"
		),
		tool(ctx, [adb, "version"], noAndroidTool(adb)),
		tool(ctx, [emulator, "-version"], noAndroidTool(emulator)),
		tool(ctx, ["ccache", "--version"], { detail: `ccache not on PATH — ${CCACHE_HINT}`, hint: CCACHE_HINT }),
		helperChecks(ctx, helper),
		xcodeChecks(ctx.exec, ctx.env),
		physicalChecks(ctx),
		sshdChecks(ctx),
	]);
	return [
		check("home", "core", homeWritable(wardenHome(ctx.env))),
		check("db", "core", dbSchema(ctx)),
		check("simctl", "optional", simctl),
		...xcode,
		check("adb", "optional", adbProbe),
		check("emulator", "optional", emulatorProbe),
		...(helper.platform === "linux" ? [check("kvm", "optional", kvmReport(kvm()))] : []),
		check(
			"install",
			"optional",
			installProbe(currentBuild(), process.execPath, installOrigin(ctx.env, process.execPath))
		),
		check("ccache", "optional", ccache),
		check("ccache-project", "optional", ccacheProject(ctx.cwd)),
		...simHelper,
		...streamPublisherChecks(ctx, helper),
		...streamReport({ ...helper, env: ctx.env, wardenHome: wardenHome(ctx.env) }),
		check("path", "optional", onPath(ctx, home)),
		check("claude-hook", "optional", claudeHook(home)),
		check("codex-hook", "optional", codexHook(ctx)),
		check("skill", "optional", skillProbe(home)),
		check("rule", "optional", ruleProbe(home)),
		check("stale-leases", "optional", staleLeases(ctx)),
		...physical,
		...sshd,
	];
}

/** The groups a person reads the rows in. `--json` keeps the order the checks run in. */
const GROUPS: ReadonlyArray<{ title: string; names: readonly string[] }> = [
	{ title: "Warden", names: ["home", "db", "install", "path", "stale-leases"] },
	{
		title: "iOS",
		names: [
			"simctl",
			"xcode",
			"xcode-mcp",
			"sim-viewer",
			"sim-helper",
			"sim-helper-health",
			"stream-publisher",
			"stream-capture",
			"ccache",
			"ccache-project",
			"ios-team",
			"ios-devices",
			"ios-runner",
		],
	},
	{ title: "Android", names: ["adb", "emulator", "kvm", "android-devices"] },
	{ title: "Agents", names: ["claude-hook", "codex-hook", "skill", "rule"] },
	{ title: "Remote access", names: [SSHD_STREAM_FORWARD] },
];

/** Checks under their group's title; one no group names is still shown, last. */
export function groupChecks(checks: readonly DoctorCheck[]): DoctorGroup[] {
	const known = new Set(GROUPS.flatMap((group) => group.names));
	return [
		...GROUPS.map(({ title, names }) => ({
			title,
			rows: names.flatMap((name) => checks.filter((check) => check.name === name)),
		})),
		{ title: "Other", rows: checks.filter((check) => !known.has(check.name)) },
	].map(({ title, rows }) => ({ title, rows: rows.map(onePhonePerLine) }));
}

function onePhonePerLine(check: DoctorCheck): DoctorCheck {
	return check.name === "ios-devices" ? { ...check, detail: check.detail.split(PHONE_SEPARATOR).join("\n") } : check;
}

/** Outside world for `warden doctor`, injectable for tests. */
export type DoctorDeps = {
	helper: HelperDeps;
	/** whether this user can use `/dev/kvm` (asked on Linux only; default: look) */
	kvm?: () => KvmState;
	/** `--fetch-helper` downloads from GitHub releases (or `WARDEN_HELPER_URL`) */
	fetch: Fetch;
	/** `--leases` inventory / pid / filesystem (default: the real ones) */
	leases?: LeaseDoctorDeps;
	/** `--fetch-helper` may take the latest release's helper when this version has no release (builds from a checkout) */
	fallbackToLatest?: boolean;
	/** the sha256 of this version's helper tarball that a release binary carries: `--fetch-helper` accepts no other */
	pinnedHelperSha256?: string;
};

/** `fetched`: downloaded into `$WARDEN_HOME/simd/<version>`; `present`: a helper that wins over that one was already there. */
type HelperFetchReport =
	| ({ status: "fetched" } & FetchedHelper)
	| { status: "present"; path: string; source: HelperLocation["source"] };

/**
 * The helper the driver would pick ahead of `$WARDEN_HOME/simd/<version>` (an env override, one next to the binary,
 * a source build): a fetched copy would never be used, so there is nothing to fetch.
 */
function helperAheadOfHome(ctx: CommandContext, helper: HelperDeps): HelperLocation | undefined {
	const located = locateHelper({
		env: ctx.env,
		execPath: helper.execPath,
		importDir: helper.importDir,
		wardenHome: wardenHome(ctx.env),
		exists: helper.exists,
		realpath: helper.realpath,
	});
	return located.success ? located.data : undefined;
}

async function fetchHelperFor(
	ctx: CommandContext,
	deps: DoctorDeps,
	json: boolean
): Promise<Result<HelperFetchReport>> {
	const present = helperAheadOfHome(ctx, deps.helper);
	if (present) {
		if (!json) ctx.out(`warden-simd already at ${present.path} (${present.source}): nothing to fetch`);
		return ok({ status: "present", path: present.path, source: present.source });
	}
	const result = await fetchHelper({
		fetch: deps.fetch,
		extract: tarExtractHelper(ctx.exec),
		env: ctx.env,
		platform: deps.helper.platform,
		arch: deps.helper.arch,
		version: deps.helper.version,
		wardenHome: wardenHome(ctx.env),
		fallbackToLatest: deps.fallbackToLatest === true,
		...(deps.pinnedHelperSha256 !== undefined ? { pinnedSha256: deps.pinnedHelperSha256 } : {}),
	});
	if (!result.success) return result;
	if (result.data.checksum === "published") {
		warn(
			ctx,
			"warden doctor: --fetch-helper: this build carries no warden-simd checksum: the download was checked against the SHA256SUMS served with it"
		);
	}
	if (result.data.release === "latest") {
		warn(
			ctx,
			`warden doctor: --fetch-helper: no release v${deps.helper.version} yet, took the latest release's warden-simd`
		);
	}
	if (!json) ctx.out(`fetched warden-simd → ${result.data.dir} (${result.data.url})`);
	return ok({ status: "fetched", ...result.data });
}

async function doctor(
	ctx: CommandContext,
	deps: DoctorDeps,
	opts: { json: boolean; fetchHelper: boolean }
): Promise<number> {
	let fetched: HelperFetchReport | undefined;
	if (opts.fetchHelper) {
		const result = await fetchHelperFor(ctx, deps, opts.json);
		if (!result.success) {
			reportError(ctx, "doctor", `--fetch-helper: ${result.error}`);
			return 1;
		}
		fetched = result.data;
	}
	const checks = await whileChecking(ctx, opts.json, "checking this machine…", (c) =>
		runChecks(c, deps.helper, deps.kvm)
	);
	const ok = checks.every((c) => c.status !== "fail");
	emitDoctor(ctx, {
		json: opts.json,
		data: { ok, os: ctx.os ?? process.platform, checks, ...(fetched ? { helperFetch: fetched } : {}) },
		scope: "doctor",
		groups: groupChecks(checks),
	});
	return ok ? 0 : 1;
}

export function createDoctorCommand(deps: DoctorDeps): Command {
	return defineCommand({
		name: "doctor",
		group: "Setup",
		summary:
			"check warden's setup: home, db, device tools, simulator helper, install method, PATH, Claude/Codex hooks + skill, stale leases (--leases: registry drift)",
		register: (cmd, ctx, done) => {
			cmd
				.option("--fetch-helper", "download warden-simd for this version into $WARDEN_HOME/simd/<version>/ first")
				.option(
					"--leases",
					"check the lease registry against the machine for drift instead (exit 1 when drift remains)"
				)
				.option("--fix", "with --leases: delete the registry rows that are safe to (never touches a device)")
				.option("--json", "machine-readable output")
				.action(async (opts) => {
					if (opts.fix === true && opts.leases !== true) {
						reportError(ctx, "doctor", "--fix needs --leases");
						return done(2);
					}
					if (opts.leases === true) {
						const leases = await import("./doctor-leases");
						return done(
							await leases.doctorLeases(ctx, deps.leases ?? leases.realLeaseDoctorDeps(), {
								json: opts.json === true,
								fix: opts.fix === true,
							})
						);
					}
					return done(await doctor(ctx, deps, { json: opts.json === true, fetchHelper: opts.fetchHelper === true }));
				});
		},
	});
}

const build = currentBuild();
const pinnedHelperSha256 = build.channel === "release" ? build.helperSha256 : undefined;

export const doctorCommand: Command = createDoctorCommand({
	helper: realHelperDeps(),
	fetch: (url) => fetch(url),
	fallbackToLatest: build.channel !== "release",
	...(pinnedHelperSha256 !== undefined ? { pinnedHelperSha256 } : {}),
});
