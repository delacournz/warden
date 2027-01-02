import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

/**
 * `~/.warden/desktop.json`: how the Warden desktop app, launched from the Dock or Finder (no PATH, no
 * `WARDEN_HOME`), finds the CLI it drives. `warden desktop` writes it; `warden view` only when it is missing or names
 * a CLI that is gone, so a one-off run from a worktree never takes it over. Always under
 * `$HOME/.warden`, whatever `WARDEN_HOME` is, because the app cannot know `WARDEN_HOME`; `wardenHome` carries it.
 * The app reads it in `src-tauri/src/dashboard/cli.rs`; keep the two shapes equal.
 */
export type DesktopRecord = {
	/** argv prefix that runs this warden (`[binary]`, or `[bun, cli.ts]` from source) */
	cli: string[];
	wardenHome: string;
	/** the warden version that wrote it */
	version: string;
	/** `toolEnv` of the writer: a Dock launch has a bare PATH, and the CLI needs adb, xcrun, bun … */
	env?: Record<string, string>;
	/** `warden desktop --install`: the copy in `~/Applications` and the version it came from */
	installed?: { app: string; version: string };
	/**
	 * This warden lives in a WSL distro: the Windows app runs it with `wsl.exe -d <distro>`, and every path above is a
	 * Linux one. `viewer` is the app's own executable as that distro sees it. Such a record is written to the Windows
	 * user folder (`%USERPROFILE%\.warden`), where the app looks.
	 */
	wsl?: { distro: string; viewer: string };
};

/** What the CLI needs to find its tools. Nothing that names a session, owner or secret. */
export const TOOL_ENV = ["PATH", "ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME", "DEVELOPER_DIR"] as const;

export function toolEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of TOOL_ENV) {
		const value = env[key];
		if (value) out[key] = value;
	}
	return out;
}

export function desktopRecordPath(env: Readonly<Record<string, string | undefined>>): string {
	return join(env.HOME ?? "~", ".warden", "desktop.json");
}

function isStringArray(v: unknown): v is string[] {
	return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function parse(raw: unknown): DesktopRecord | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const r = raw as Record<string, unknown>;
	if (!isStringArray(r.cli) || typeof r.wardenHome !== "string" || typeof r.version !== "string") return undefined;
	const record: DesktopRecord = { cli: r.cli, wardenHome: r.wardenHome, version: r.version };
	const e = r.env;
	if (typeof e === "object" && e !== null && Object.values(e).every((v) => typeof v === "string")) {
		record.env = e as Record<string, string>;
	}
	const i = r.installed;
	if (typeof i === "object" && i !== null) {
		const { app, version } = i as Record<string, unknown>;
		if (typeof app === "string" && typeof version === "string") record.installed = { app, version };
	}
	const w = r.wsl;
	if (typeof w === "object" && w !== null) {
		const { distro, viewer } = w as Record<string, unknown>;
		if (typeof distro === "string" && typeof viewer === "string") record.wsl = { distro, viewer };
	}
	return record;
}

/** Every absolute path in `cli` still exists (the app's `dashboard/cli.rs` `runnable` checks the same). */
export function recordRunnable(record: DesktopRecord): boolean {
	return record.cli.length > 0 && record.cli.filter((p) => isAbsolute(p)).every((p) => existsSync(p));
}

export function readDesktopRecord(env: Readonly<Record<string, string | undefined>>): DesktopRecord | undefined {
	try {
		return parse(JSON.parse(readFileSync(desktopRecordPath(env), "utf8")));
	} catch {
		return undefined;
	}
}

/** Atomic write. A record without `installed` keeps the one on disk (only `--install` changes it). */
export function writeDesktopRecord(env: Readonly<Record<string, string | undefined>>, record: DesktopRecord): void {
	const path = desktopRecordPath(env);
	const installed = record.installed ?? readDesktopRecord(env)?.installed;
	const next: DesktopRecord = { ...record, ...(installed ? { installed } : {}) };
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(next, null, "\t")}\n`, { mode: 0o600 });
	renameSync(tmp, path);
}
