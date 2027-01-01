import { describe, expect, test } from "bun:test";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { findSpec, type Git, siblingFolder } from "./local-spec";

/** A git that answers one reply and records how it was asked. */
function fakeGit(reply: Result<string>, calls: Array<{ cwd: string; args: readonly string[] }> = []): Git {
	return (cwd, args) => {
		calls.push({ cwd, args });
		return reply;
	};
}

describe("siblingFolder", () => {
	test("is beside the main checkout, also when run in a worktree kept somewhere else", () => {
		const git = fakeGit(ok("/code/warden/.git\n"));
		expect(siblingFolder("/elsewhere/worktrees/w1", git)).toEqual({ success: true, data: "/code/warden-monorepo" });
	});

	test("outside a git checkout is an error", () => {
		expect(siblingFolder("/x", fakeGit(err("not a git repository"))).success).toBe(false);
	});
});

describe("findSpec", () => {
	const folder = "/code/warden-monorepo";

	test("finds the contract by its file name, committed or not", () => {
		const calls: Array<{ cwd: string; args: readonly string[] }> = [];
		expect(findSpec(folder, fakeGit(ok("some/dir/warden-cli.openapi.json\0"), calls))).toEqual({
			success: true,
			data: `${folder}/some/dir/warden-cli.openapi.json`,
		});
		expect(calls[0]?.cwd).toBe(folder);
		expect(calls[0]?.args).toContain("--others");
	});

	test("no checkout, no contract in it, or two of them are errors that name the folder", () => {
		const errorOf = (reply: Result<string>) => {
			const r = findSpec(folder, fakeGit(reply));
			return r.success ? "ok" : r.error;
		};
		expect(errorOf(err("no such folder"))).toBe(`${folder}: no such folder`);
		expect(errorOf(ok(""))).toContain(`${folder}: no warden-cli.openapi.json`);
		expect(errorOf(ok("a/warden-cli.openapi.json\0b/warden-cli.openapi.json\0"))).toContain("more than one");
	});
});
