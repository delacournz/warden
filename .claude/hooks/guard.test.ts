import { describe, expect, test } from "bun:test";
import { decide, parseSegments } from "./guard";

const denied = (command: string): string => {
	const result = decide(command);
	if (result.decision !== "deny") throw new Error(`expected deny: ${command}`);
	return result.reason;
};

describe("allow", () => {
	test.each([
		"git status",
		"git push origin develop",
		"git push -u origin feat/main-menu",
		"git push origin HEAD:feat/x",
		"git push --force-with-lease origin feat/x",
		'git commit -m "fix: x"',
		'git commit -m "never use --no-verify"',
		'git commit -m "-n"',
		"git commit -am msg",
		'echo "gh signoff"',
		"echo gh signoff",
		"grep 'git push origin main' notes.md",
		"gh signoff status",
		"gh extension install basecamp/gh-signoff",
		"bun run signoff",
		"bun run signoff -- --dry-run",
		"bun changeset status --since=origin/develop",
		"bun run typecheck && bun run check",
		"bun run --cwd apps/docs dev",
		"bun test .claude/hooks",
		"git log --oneline origin/main..HEAD",
		"git fetch origin main",
		"git checkout main",
		"ls",
		"",
	])("%s", (command) => {
		expect(decide(command).decision).toBe("allow");
	});

	test("heredoc body is not a command", () => {
		const cmd = "cat <<'EOF'\ngh signoff\ngit push origin main\nEOF\ngit status";
		expect(decide(cmd).decision).toBe("allow");
	});

	test("commit message heredoc mentioning --no-verify", () => {
		const cmd = "git commit -m \"$(cat <<'EOF'\nnever --no-verify\nEOF\n)\"";
		expect(decide(cmd).decision).toBe("allow");
	});
});

describe("gh signoff", () => {
	test.each([
		"gh signoff",
		"gh signoff create",
		"gh signoff create -f",
		"git status && gh signoff",
		"cd x; gh signoff",
		"true | gh signoff",
		"GH_TOKEN=x gh signoff",
		"bash -c 'gh signoff'",
	])("%s", (command) => {
		expect(denied(command)).toContain("bun run signoff");
	});
});

describe("--no-verify", () => {
	test.each([
		"git commit --no-verify -m x",
		"git commit -m x --no-verify",
		"git commit -n -m x",
		"git commit -nm x",
		"git commit -anm x",
		"git -C ../x commit -n",
		"git push --no-verify origin feat/x",
		"git add . && git commit --no-verify",
	])("%s", (command) => {
		expect(denied(command)).toContain("--no-verify");
	});
});

describe("push main", () => {
	test.each([
		"git push origin main",
		"git push -u origin main",
		"git push --force origin main",
		"git push origin +main",
		"git push origin HEAD:main",
		"git push origin HEAD:refs/heads/main",
		"git push origin feat/x:main",
		"git push origin --delete main",
		"git -C /x push origin main",
		"git fetch && git push origin main",
	])("%s", (command) => {
		expect(denied(command)).toContain("promote.yml");
	});
});

describe("version and release", () => {
	test.each([
		"bun run version",
		"bun run release 1.2.3",
		"bun run --cwd . release 1.2.3",
		"bun apps/cli/scripts/release.ts 1.2.3",
		"bun changeset version",
		"bunx changeset version",
		"npx changeset version",
		"bun run version && git status",
	])("%s", (command) => {
		expect(denied(command)).toContain("changeset");
	});
});

describe("parseSegments", () => {
	test("splits on separators and keeps quoted words whole", () => {
		expect(parseSegments('a b && c "d e" ; f | g')).toEqual([["a", "b"], ["c", "d e"], ["f"], ["g"]]);
	});
	test("unbalanced quote does not hang", () => {
		expect(parseSegments("echo 'abc")).toEqual([["echo", "abc"]]);
	});
});
