import {
	accessSync,
	chmodSync,
	constants,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { Exec, ExecOptions } from "@delacour/warden-core/exec";
import { type AsyncResult, type ErrorResult, err, ok, type Result } from "@delacour/warden-types/result";
import { NPM_PACKAGE, releaseTarget } from "../npm/platforms";
import type { BuildInfo } from "./build-info";
import { installBinary } from "./install-binary";
import { recordInstallOrigin } from "./install-origin";
import {
	downloadNpmBinary,
	type Fetch,
	latestNpmVersion,
	npmRegistry,
	npmTagVersion,
	platformDist,
} from "./npm-registry";
import { detectPackageInstall } from "./package-install";
import { compareVersions, parseVersion } from "./version";

/**
 * How a runner replaces its own warden with nobody at the Mac (`hosts/auto-update.ts` decides when). It keeps the way
 * warden was installed: a global npm or bun install goes through that package manager, at an exact version and into the
 * prefix this binary runs from; a binary on its own is swapped. Whatever the way, the new binary is first downloaded
 * from the registry, checked against its sha512 and run once ({@link PREFLIGHT_ARGS}); nothing changes before that.
 */

type NpmInstall = { kind: "npm"; prefix: string };
type BunInstall = { kind: "bun"; root: string };
export type SupportedInstall = { kind: "binary" } | NpmInstall | BunInstall;
export type SelfInstall = SupportedInstall | { kind: "unsupported"; reason: "install-kind" | "not-writable" };

export type SelfUpdateFailure = {
	reason: "registry-unreachable" | "integrity" | "preflight" | "install";
	/** for the runner's own log only: may name paths, so it never goes to the relay */
	message: string;
};

export type SelfUpdateDeps = {
	exec: Exec;
	fetch: Fetch;
	env: Record<string, string | undefined>;
	/** the running binary */
	execPath: string;
	platform: string;
	arch: string;
};

/** What the new binary is asked before it replaces this one. It must not dial: that would close the live uplink. */
export const PREFLIGHT_ARGS = ["host", "uplink", "--preflight"] as const;

const PREFLIGHT_TIMEOUT_MS = 60_000;
const MANAGER_TIMEOUT_MS = 10 * 60_000;

function writable(path: string): boolean {
	try {
		accessSync(path, constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * pnpm is left out on purpose: its real path holds the version, so the LaunchAgent would go on starting the old one.
 * A build from source has no release to follow.
 */
export function detectSelfInstall(o: { execPath: string; channel: BuildInfo["channel"] }): SelfInstall {
	const managed = detectPackageInstall(o.execPath);
	const global = managed?.kind === "npm-global" || managed?.kind === "bun-global";
	if (managed === undefined ? o.channel !== "release" : !global) {
		return { kind: "unsupported", reason: "install-kind" };
	}
	if (!writable(dirname(o.execPath))) return { kind: "unsupported", reason: "not-writable" };
	if (managed === undefined) return { kind: "binary" };
	const before = (marker: string) => o.execPath.slice(0, o.execPath.indexOf(marker));
	return managed.kind === "bun-global"
		? { kind: "bun", root: before("/install/global/node_modules/") }
		: { kind: "npm", prefix: before("/lib/node_modules/") };
}

/**
 * The newest release for the channel `current` is on: `latest`, and for an alpha build the `alpha` tag too, whichever
 * is newer, so an alpha runner moves on to the release it was a preview of.
 */
export async function newestForChannel(fetch: Fetch, registry: string, current: string): AsyncResult<string> {
	const latest = await latestNpmVersion(fetch, registry);
	if (!latest.success) return latest;
	const alpha = parseVersion(current)?.pre[0] === "alpha" ? await npmTagVersion(fetch, registry, "alpha") : ok(null);
	if (!alpha.success) return alpha;
	const newest = alpha.data !== null && compareVersions(alpha.data, latest.data) > 0 ? alpha.data : latest.data;
	return parseVersion(newest) === undefined ? err(`${registry} gave a version that is not one`) : ok(newest);
}

/** The manager that belongs to the install when it is there, else the one on `PATH`. */
function managerCommand(
	install: NpmInstall | BunInstall,
	o: { registry: string; version: string; path: string | undefined }
): { cmd: string[]; opts: ExecOptions } {
	const bin = join(install.kind === "npm" ? install.prefix : install.root, "bin");
	const own = join(bin, install.kind);
	const tool = existsSync(own) ? own : install.kind;
	const PATH = o.path ? `${bin}${delimiter}${o.path}` : bin;
	const tail = [`--registry=${o.registry}`, `${NPM_PACKAGE}@${o.version}`];
	if (install.kind === "npm") {
		const cmd = [tool, "install", "-g", "--ignore-scripts", "--prefix", install.prefix, ...tail];
		return { cmd, opts: { env: { PATH }, timeoutMs: MANAGER_TIMEOUT_MS } };
	}
	const cmd = [tool, "add", "-g", "--ignore-scripts", ...tail];
	return { cmd, opts: { env: { PATH, BUN_INSTALL: install.root }, timeoutMs: MANAGER_TIMEOUT_MS } };
}

function failure(reason: SelfUpdateFailure["reason"], message: string): ErrorResult<SelfUpdateFailure> {
	return { success: false, error: { reason, message } };
}

async function download(
	deps: SelfUpdateDeps,
	registry: string,
	version: string
): Promise<Result<Uint8Array, SelfUpdateFailure>> {
	const target = releaseTarget(deps.platform, deps.arch);
	if (!target.success) return failure("install", target.error);
	const dist = await platformDist(deps.fetch, registry, target.data, version);
	if (!dist.success) return failure("registry-unreachable", dist.error);
	const bytes = await downloadNpmBinary(deps.fetch, dist.data);
	if (bytes.success) return ok(bytes.data);
	return failure(bytes.error.startsWith("GET ") ? "registry-unreachable" : "integrity", bytes.error);
}

/** Put the checked binary in place, the way this warden was installed. */
async function replace(
	deps: SelfUpdateDeps,
	install: SupportedInstall,
	next: { registry: string; version: string; staged: string; bytes: Uint8Array }
): Promise<Result<void, SelfUpdateFailure>> {
	if (install.kind === "binary") {
		const swapped = await installBinary(deps.exec, next.staged, deps.execPath, next.version);
		if (!swapped.success) return failure("install", swapped.error);
		recordInstallOrigin(deps.env, deps.execPath, "npm");
		return ok(undefined);
	}
	const { cmd, opts } = managerCommand(install, { ...next, path: deps.env.PATH });
	const ran = await deps.exec(cmd, opts);
	if (ran.exitCode !== 0) {
		return failure("install", `${install.kind} exited ${ran.exitCode}: ${ran.stderr.trim()}`);
	}
	// the manager downloads its own copy: it must be the one that was checked, at the path the LaunchAgent starts
	if (!existsSync(deps.execPath) || !readFileSync(deps.execPath).equals(next.bytes)) {
		return failure("install", `${install.kind} did not put ${next.version} at ${deps.execPath}`);
	}
	return ok(undefined);
}

/** Leftovers in the temp directory are not a reason to call a finished install a failed one. */
function dropStaged(dir: string): void {
	try {
		rmSync(join(dir, "warden"), { force: true });
		rmdirSync(dir);
	} catch {}
}

/** Replace this warden with `version`. A failure before the last step has changed nothing on the Mac. */
export async function installVersion(
	deps: SelfUpdateDeps,
	install: SupportedInstall,
	version: string
): Promise<Result<void, SelfUpdateFailure>> {
	const registry = npmRegistry(deps.env);
	if (!registry.success) return failure("registry-unreachable", registry.error);
	const bytes = await download(deps, registry.data, version);
	if (!bytes.success) return bytes;
	let dir: string | undefined;
	try {
		dir = mkdtempSync(join(tmpdir(), "warden-self-update-"));
		const staged = join(dir, "warden");
		writeFileSync(staged, bytes.data);
		chmodSync(staged, 0o755);
		const flight = await deps.exec([staged, ...PREFLIGHT_ARGS], { timeoutMs: PREFLIGHT_TIMEOUT_MS });
		if (flight.exitCode !== 0) {
			return failure("preflight", `${version} exited ${flight.exitCode}: ${flight.stderr.trim()}`);
		}
		return await replace(deps, install, { registry: registry.data, version, staged, bytes: bytes.data });
	} catch (e) {
		return failure("install", e instanceof Error ? e.message : String(e));
	} finally {
		if (dir !== undefined) dropStaged(dir);
	}
}
