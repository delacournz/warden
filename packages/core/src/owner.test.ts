import { describe, expect, test } from "bun:test";
import { createGitFactsCache, type GitSyncRun } from "./git-facts";
import { detectOwner, inPlaceShellOwner, parseGitInfo, readGitInfo, SESSION_ENV } from "./owner";
import type { Lease, Owner } from "./types";

const base = { pid: 100, ppid: 50, cwd: "/work/app", env: {} };

describe("detectOwner", () => {
	test("hook session id wins", () => {
		expect(detectOwner({ ...base, sessionId: "hook-s", env: { CLAUDE_CODE_SESSION_ID: "env-s" } })).toEqual({
			kind: "agent",
			sessionId: "hook-s",
			cwd: "/work/app",
		});
	});

	test("claude env session id", () => {
		expect(detectOwner({ ...base, env: { CLAUDE_CODE_SESSION_ID: "env-s" } })).toMatchObject({
			kind: "agent",
			sessionId: "env-s",
		});
		expect(detectOwner({ ...base, env: { CLAUDE_SESSION_ID: "old" } })).toMatchObject({ sessionId: "old" });
		expect(detectOwner({ ...base, env: { WARDEN_SESSION_ID: "w" } })).toMatchObject({ sessionId: "w" });
	});

	test("codex env session id: the root session, else the thread", () => {
		expect(detectOwner({ ...base, env: { CODEX_SESSION_ID: "root", CODEX_THREAD_ID: "sub" } })).toMatchObject({
			kind: "agent",
			sessionId: "root",
		});
		expect(detectOwner({ ...base, env: { CODEX_THREAD_ID: "t" } })).toMatchObject({ kind: "agent", sessionId: "t" });
	});

	test("session env precedence: WARDEN_SESSION_ID, then Codex, then Claude", () => {
		const env: Record<string, string> = Object.fromEntries(SESSION_ENV.map((key) => [key, key]));
		expect(SESSION_ENV).toEqual([
			"WARDEN_SESSION_ID",
			"CODEX_SESSION_ID",
			"CODEX_THREAD_ID",
			"CLAUDE_CODE_SESSION_ID",
			"CLAUDE_SESSION_ID",
		]);
		for (const key of SESSION_ENV) {
			expect(detectOwner({ ...base, env })).toMatchObject({ kind: "agent", sessionId: key });
			delete env[key];
		}
		expect(detectOwner({ ...base, env })).toMatchObject({ kind: "user" });
	});

	test("CI outranks every session env", () => {
		expect(detectOwner({ ...base, env: { CI: "1", WARDEN_SESSION_ID: "w", CODEX_SESSION_ID: "c" } })).toMatchObject({
			kind: "ci",
		});
	});

	test("CI", () => {
		expect(detectOwner({ ...base, env: { CI: "true", GITHUB_RUN_ID: "123" } })).toEqual({ kind: "ci", runId: "123" });
		expect(detectOwner({ ...base, env: { CI: "1" } })).toEqual({ kind: "ci", runId: "ci" });
	});

	test("falls back to user with parent pid", () => {
		expect(detectOwner({ ...base, env: { TTY: "/dev/ttys001" } })).toEqual({
			kind: "user",
			pid: 50,
			tty: "/dev/ttys001",
			cwd: "/work/app",
		});
	});

	test("run by the npm shim: the owner is the shell that ran the shim, the same pid on every call", () => {
		const viaShim = (shimPid: number) =>
			detectOwner({ ...base, ppid: shimPid, env: { WARDEN_SHIM_PID: String(shimPid), WARDEN_SHIM_PPID: "42" } });
		expect(viaShim(700)).toEqual({ kind: "user", pid: 42, cwd: "/work/app" });
		expect(viaShim(701)).toEqual(viaShim(700));
	});

	test("git info populates repo + worktree", () => {
		expect(
			detectOwner({ ...base, env: { CLAUDE_CODE_SESSION_ID: "s" }, git: { repo: "warden", worktree: "cowrie@main" } })
		).toEqual({ kind: "agent", sessionId: "s", cwd: "/work/app", repo: "warden", worktree: "cowrie@main" });
	});
});

describe("parseGitInfo", () => {
	test("linked worktree: repo from common dir, worktree from toplevel + branch", () => {
		expect(
			parseGitInfo({
				toplevel: "/Users/c/orca/workspaces/warden/cowrie",
				commonDir: "/Users/c/code/warden/.git",
				branch: "feature/cowrie",
			})
		).toEqual({ repo: "warden", worktree: "cowrie@feature/cowrie" });
	});

	test("main checkout", () => {
		expect(parseGitInfo({ toplevel: "/code/warden", commonDir: "/code/warden/.git", branch: "main" })).toEqual({
			repo: "warden",
			worktree: "warden@main",
		});
	});

	test("detached head", () => {
		expect(parseGitInfo({ toplevel: "/code/warden", commonDir: "/code/warden/.git", branch: "" })).toEqual({
			repo: "warden",
			worktree: "warden",
		});
	});
});

describe("readGitInfo", () => {
	const COMBINED = "rev-parse --show-toplevel --git-common-dir --symbolic-full-name HEAD";

	/** Fake sync git: one canned answer per argv, every spawn recorded. */
	function fakeRun(answers: Record<string, { exitCode?: number; stdout: string }>) {
		const spawns: string[] = [];
		const run: GitSyncRun = (_cwd, args) => {
			const joined = args.join(" ");
			spawns.push(joined);
			const answer = answers[joined];
			return answer ? { exitCode: answer.exitCode ?? 0, stdout: answer.stdout } : { exitCode: 128, stdout: "" };
		};
		return { spawns, run };
	}

	test("owner resolution is one git spawn", () => {
		const git = fakeRun({ [COMBINED]: { stdout: "/w/cowrie\n/code/warden/.git\nrefs/heads/feature/cowrie\n" } });
		const info = readGitInfo("/w/cowrie/app", { run: git.run, cache: createGitFactsCache() });
		expect(info).toEqual({ repo: "warden", worktree: "cowrie@feature/cowrie" });
		expect(git.spawns).toEqual([COMBINED]);
	});

	test("a second resolution of the same cwd spawns nothing", () => {
		const git = fakeRun({ [COMBINED]: { stdout: "/code/warden\n/code/warden/.git\nrefs/heads/main\n" } });
		const cache = createGitFactsCache();
		const first = readGitInfo("/code/warden", { run: git.run, cache });
		const second = readGitInfo("/code/warden", { run: git.run, cache });
		expect(second).toEqual(first);
		expect(git.spawns).toHaveLength(1);
	});

	test("detached HEAD drops the branch from the worktree label", () => {
		const git = fakeRun({ [COMBINED]: { stdout: "/code/warden\n/code/warden/.git\nHEAD\n" } });
		expect(readGitInfo("/code/warden", { run: git.run, cache: createGitFactsCache() })).toEqual({
			repo: "warden",
			worktree: "warden",
		});
		expect(git.spawns).toHaveLength(1);
	});

	test("an empty repo (no commit yet) still resolves, with the old branch call", () => {
		const git = fakeRun({
			[COMBINED]: { exitCode: 128, stdout: "/code/new\n/code/new/.git\n" },
			"branch --show-current": { stdout: "main\n" },
		});
		expect(readGitInfo("/code/new", { run: git.run, cache: createGitFactsCache() })).toEqual({
			repo: "new",
			worktree: "new@main",
		});
		expect(git.spawns).toEqual([COMBINED, "branch --show-current"]);
	});

	test("outside git there is no info, after one spawn", () => {
		const git = fakeRun({});
		expect(readGitInfo("/tmp/plain", { run: git.run, cache: createGitFactsCache() })).toBeUndefined();
		expect(git.spawns).toHaveLength(1);
	});
});

describe("detectOwner on a host", () => {
	test("WARDEN_HOST_OWNER (set by __host-serve) wins over every other source", () => {
		const owner = detectOwner({
			env: { WARDEN_HOST_OWNER: '{"machineId":"m1","user":"chris"}', CI: "true", WARDEN_SESSION_ID: "s" },
			pid: 1,
			ppid: 2,
			cwd: "/",
			sessionId: "hook",
		});
		expect(owner).toEqual({ kind: "host", machineId: "m1", user: "chris" });
	});

	test("a malformed value is ignored", () => {
		const owner = detectOwner({ env: { WARDEN_HOST_OWNER: "{}" }, pid: 1, ppid: 2, cwd: "/" });
		expect(owner.kind).toBe("user");
	});
});

describe("inPlaceShellOwner", () => {
	const shellOwner: Owner = { kind: "user", pid: 4000, cwd: "/w" };
	const STARTED = 1_000_000;
	const lease = (pid: number, acquiredAt: number) => ({ owner: { kind: "user", pid, cwd: "/w" }, acquiredAt }) as Lease;
	/** leases by pid, and each pid's start time */
	const deps = (leases: Lease[], startedAt: number | "unknown" = STARTED) => ({
		leasesOf: (o: Owner) => leases.filter((l) => l.owner.kind === "user" && o.kind === "user" && l.owner.pid === o.pid),
		startedAt: () => (startedAt === "unknown" ? undefined : startedAt),
	});

	test("a process whose own pid holds a lease claimed since it started is the shell that ran it in place", () => {
		const got = inPlaceShellOwner(shellOwner, { env: {}, pid: 4242, ppid: 4000 }, deps([lease(4242, STARTED + 500)]));
		expect(got).toEqual({ ...shellOwner, pid: 4242 });
	});

	test("through the npm shim, the shim's pid is the shell's", () => {
		const env = { WARDEN_SHIM_PID: "4242", WARDEN_SHIM_PPID: "4000" };
		const got = inPlaceShellOwner(shellOwner, { env, pid: 6000, ppid: 4242 }, deps([lease(4242, STARTED + 500)]));
		expect(got).toMatchObject({ pid: 4242 });
	});

	test("a lease from before this process started (a reused pid's earlier holder) is not adopted", () => {
		const got = inPlaceShellOwner(
			shellOwner,
			{ env: {}, pid: 4242, ppid: 4000 },
			deps([lease(4242, STARTED - 60_000)])
		);
		expect(got).toEqual(shellOwner);
	});

	test("within the start time's one-second resolution it still counts", () => {
		const got = inPlaceShellOwner(shellOwner, { env: {}, pid: 4242, ppid: 4000 }, deps([lease(4242, STARTED - 900)]));
		expect(got).toMatchObject({ pid: 4242 });
	});

	test("an unknown start time adopts nothing", () => {
		const got = inPlaceShellOwner(
			shellOwner,
			{ env: {}, pid: 4242, ppid: 4000 },
			deps([lease(4242, STARTED + 500)], "unknown")
		);
		expect(got).toEqual(shellOwner);
	});

	test("nothing held by this process: the invoking shell", () => {
		expect(inPlaceShellOwner(shellOwner, { env: {}, pid: 4242, ppid: 4000 }, deps([lease(777, STARTED + 1)]))).toEqual(
			shellOwner
		);
	});

	test("agents and CI are untouched", () => {
		const agent: Owner = { kind: "agent", sessionId: "s", cwd: "/w" };
		expect(inPlaceShellOwner(agent, { env: {}, pid: 4242, ppid: 4000 }, deps([lease(4242, STARTED + 1)]))).toEqual(
			agent
		);
	});
});
