import { basename, dirname, isAbsolute, resolve } from "node:path";
import { type GitFactsSyncOptions, readGitFactsSync } from "./git-facts";
import { HOST_OWNER_ENV, parseHostOwner } from "./hosts/registry";
import { invokingPid, launchedPid } from "./shim-owner";
import type { Lease, Owner } from "./types";

export type GitInfo = { repo: string; worktree: string };

export type OwnerContext = {
	env: Record<string, string | undefined>;
	pid: number;
	ppid: number;
	cwd: string;
	/** Claude session id from hook stdin, when running as a hook */
	sessionId?: string;
	git?: GitInfo;
};

/**
 * Env vars naming the calling agent session, first one set wins. Codex gives its shell commands `CODEX_SESSION_ID` (the
 * root session, shared by its subagents) and `CODEX_THREAD_ID`.
 */
export const SESSION_ENV = [
	"WARDEN_SESSION_ID",
	"CODEX_SESSION_ID",
	"CODEX_THREAD_ID",
	"CLAUDE_CODE_SESSION_ID",
	"CLAUDE_SESSION_ID",
] as const;

/** `CI` is `true` / `1`, or `GITHUB_ACTIONS=true`. */
export function isCi(env: OwnerContext["env"]): boolean {
	const ci = env.CI?.toLowerCase();
	return ci === "true" || ci === "1" || env.GITHUB_ACTIONS === "true";
}

/**
 * Who is claiming. Order: a host owner `__host-serve` handed down (`WARDEN_HOST_OWNER`) → hook session id → CI → session env (`SESSION_ENV`) → the user's parent process (the invoking shell; through the npm shim,
 * the shim's parent: `invokingPid`).
 */
export function detectOwner(ctx: OwnerContext): Owner {
	const host = parseHostOwner(ctx.env[HOST_OWNER_ENV]);
	if (host) return host;
	const location = ctx.git ? { repo: ctx.git.repo, worktree: ctx.git.worktree } : {};
	if (ctx.sessionId) return { kind: "agent", sessionId: ctx.sessionId, cwd: ctx.cwd, ...location };
	if (isCi(ctx.env)) {
		return { kind: "ci", runId: ctx.env.GITHUB_RUN_ID ?? ctx.env.CI_PIPELINE_ID ?? ctx.env.BUILDKITE_BUILD_ID ?? "ci" };
	}
	for (const key of SESSION_ENV) {
		const sessionId = ctx.env[key];
		if (sessionId) return { kind: "agent", sessionId, cwd: ctx.cwd, ...location };
	}
	const tty = ctx.env.TTY ? { tty: ctx.env.TTY } : {};
	return { kind: "user", pid: invokingPid(ctx.env, ctx.ppid), ...tty, cwd: ctx.cwd, ...location };
}

/**
 * A user owner is the invoking shell, except for a shell that ran its last command in place
 * (`bash -c "warden claim … && warden view"`: no fork, so this warden, or the npm shim that started it, now has the
 * shell's pid, and the shell's parent as its parent). A user lease held by that pid can only be the shell's that
 * became this process, so the caller is that shell. Only a lease acquired since that process started counts: one an
 * earlier holder of a reused pid left behind (a closed terminal's, not yet reaped) does not, and neither does any when
 * the start time is unknown.
 */
export function inPlaceShellOwner(
	owner: Owner,
	ctx: Pick<OwnerContext, "env" | "pid" | "ppid">,
	deps: { leasesOf: (owner: Owner) => readonly Lease[]; startedAt: (pid: number) => number | undefined }
): Owner {
	if (owner.kind !== "user") return owner;
	const self = launchedPid(ctx.env, ctx.pid, ctx.ppid);
	if (self === owner.pid) return owner;
	const shell: Owner = { ...owner, pid: self };
	const held = deps.leasesOf(shell);
	if (held.length === 0) return owner;
	const started = deps.startedAt(self);
	if (started === undefined) return owner;
	return held.some((l) => l.acquiredAt >= started - START_SLACK_MS) ? shell : owner;
}

/** `ps` reports a start time to the second: a lease acquired within that second of the start still counts. */
const START_SLACK_MS = 1_000;

/** repo = parent dir of the shared git dir; worktree = checkout dir name + `@branch`. */
export function parseGitInfo(raw: { toplevel: string; commonDir: string; branch: string }): GitInfo {
	const common = isAbsolute(raw.commonDir) ? raw.commonDir : resolve(raw.toplevel, raw.commonDir);
	const repo = basename(common) === ".git" ? basename(dirname(common)) : basename(common).replace(/\.git$/, "");
	const dir = basename(raw.toplevel);
	return { repo, worktree: raw.branch ? `${dir}@${raw.branch}` : dir };
}

/**
 * Impure: git toplevel / common dir / branch for `cwd` — one `git rev-parse`, memoised per cwd (see
 * `git-facts`). Pass `cache` to scope the memo to one command; the default is a short-lived shared one.
 */
export function readGitInfo(cwd: string, options: GitFactsSyncOptions = {}): GitInfo | undefined {
	const facts = readGitFactsSync(cwd, options);
	return facts ? parseGitInfo(facts) : undefined;
}

/** Impure convenience: owner for the current process. */
export function currentOwner(sessionId?: string): Owner {
	const cwd = process.cwd();
	const ctx: OwnerContext = { env: process.env, pid: process.pid, ppid: process.ppid, cwd };
	const gitInfo = readGitInfo(cwd);
	if (gitInfo) ctx.git = gitInfo;
	if (sessionId) ctx.sessionId = sessionId;
	return detectOwner(ctx);
}
