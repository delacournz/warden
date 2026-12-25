import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { wardenHome } from "@delacour/warden-core/store";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { toolEnv } from "../viewer/desktop-record";

/**
 * `$WARDEN_HOME/host-env.json`: the tool env of whoever ran `warden host grant`. sshd gives a forced command a bare
 * env, so `__host-serve` adds it to the command it runs. Data, never shell: it is parsed as JSON and only the
 * `toolEnv` names are read back. It outlives the `authorized_keys` lines and the warden binary.
 */

type Env = Readonly<Record<string, string | undefined>>;

const SYSTEM_DIRS: ReadonlySet<string> = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
/** What an sshd session has on `PATH` by itself (macOS and Linux): no sign that a person chose it. */
const SSHD_DIRS: ReadonlySet<string> = new Set([
	...SYSTEM_DIRS,
	"/usr/local/bin",
	"/usr/local/sbin",
	"/usr/games",
	"/usr/local/games",
	"/snap/bin",
]);
/** Either one names the SDK, so they are kept or replaced together. */
const SDK_KEYS: ReadonlySet<string> = new Set(["ANDROID_HOME", "ANDROID_SDK_ROOT"]);

const namesSdk = (env: Env): boolean => [...SDK_KEYS].some((key) => env[key]);

const pathDirs = (path: string | undefined): string[] => (path?.split(":") ?? []).filter((d) => isAbsolute(d));

/** `dirs` once each as a PATH, the system dirs last so their stubs shadow nothing. */
function joinPath(dirs: readonly string[]): string {
	const unique = [...new Set(dirs)];
	return [...unique.filter((d) => !SYSTEM_DIRS.has(d)), ...unique.filter((d) => SYSTEM_DIRS.has(d))].join(":");
}

/**
 * The PATH to save when `given` grants over `saved`: saved dirs never change their order. A dir new to the file goes
 * ahead of them, unless sshd gives it to every session (`SSHD_DIRS`), then behind: a bare re-grant outranks nothing.
 * The first grant keeps its shell's order.
 */
function grantedPath(saved: string | undefined, given: string | undefined): string {
	const kept = pathDirs(saved);
	const fresh = pathDirs(given).filter((d) => !kept.includes(d));
	const ahead = kept.length === 0 ? fresh : fresh.filter((d) => !SSHD_DIRS.has(d));
	return joinPath([...ahead, ...kept, ...fresh.filter((d) => !ahead.includes(d))]);
}

export function hostEnvPath(env: Env): string {
	return join(wardenHome(env), "host-env.json");
}

/** The saved tool env; a missing or unreadable file is empty, so it never fails a served command. */
export function readHostEnv(env: Env): Record<string, string> {
	try {
		const raw: unknown = JSON.parse(readFileSync(hostEnvPath(env), "utf8"));
		if (typeof raw !== "object" || raw === null) return {};
		const strings = Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string");
		return toolEnv(Object.fromEntries(strings));
	} catch {
		return {};
	}
}

/**
 * Save `env`'s tool variables over the saved ones. A name `env` lacks keeps its saved value and PATH dirs add up
 * (`grantedPath`): `host setup` grants again on every upgrade, over an ssh shell that reads no profile.
 */
export function saveHostEnv(env: Env): Result<void> {
	const given = toolEnv(env);
	const saved = readHostEnv(env);
	const kept = Object.entries(saved).filter(([key]) => !(SDK_KEYS.has(key) && namesSdk(given)));
	const next: Record<string, string> = { ...Object.fromEntries(kept), ...given };
	const dirs = grantedPath(saved.PATH, given.PATH);
	if (dirs !== "") next.PATH = dirs;
	if (Object.keys(next).length === 0) return ok(undefined);
	const path = hostEnvPath(env);
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(next, null, "\t")}\n`, { mode: 0o600 });
		renameSync(tmp, path);
		return ok(undefined);
	} catch (error) {
		return err(`cannot save ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * `env` plus the saved tool env. PATH is both, saved dirs first (sshd always sets one). Any other variable `env` has
 * wins, and a saved directory that no longer exists is left out so the default SDK fallback can apply.
 */
export function withHostEnv(
	env: Env,
	saved: Env,
	exists: (path: string) => boolean = existsSync
): Record<string, string | undefined> {
	const out: Record<string, string | undefined> = { ...env };
	for (const [key, value] of Object.entries(toolEnv(saved))) {
		if (key === "PATH") out.PATH = joinPath([...pathDirs(value), ...pathDirs(env.PATH)]);
		else if (!env[key] && !(SDK_KEYS.has(key) && namesSdk(env)) && exists(value)) out[key] = value;
	}
	return out;
}
