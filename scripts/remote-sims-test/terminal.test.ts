import { describe, expect, test } from "bun:test";
import { appleScriptString, shellLine, shellQuote, terminalPlan } from "./terminal";

describe("shellQuote", () => {
	test("leaves safe words bare", () => {
		expect(shellQuote("warden")).toBe("warden");
		expect(shellQuote("--ice=turn")).toBe("--ice=turn");
		expect(shellQuote("/Users/me/.local/bin")).toBe("/Users/me/.local/bin");
	});

	test("single-quotes anything with spaces or shell characters", () => {
		expect(shellQuote("a b")).toBe("'a b'");
		expect(shellQuote("$HOME")).toBe("'$HOME'");
		expect(shellQuote("")).toBe("''");
	});

	test("escapes embedded single quotes", () => {
		expect(shellQuote("it's")).toBe("'it'\\''s'");
	});
});

describe("shellLine", () => {
	test("cds, puts the bin dir first on PATH, exports env, then runs argv", () => {
		const line = shellLine({
			cwd: "/repo dir",
			pathPrefix: "/Users/me/.local/bin",
			env: { WARDEN_ACCOUNT: "staging" },
			argv: ["warden", "view", "lease 1"],
		});
		expect(line).toBe(
			`cd '/repo dir' && export PATH=/Users/me/.local/bin:"$PATH" WARDEN_ACCOUNT=staging && hash -r && warden view 'lease 1'`
		);
	});

	test("a raw command is passed through untouched (for globs like $TMPDIR/*.log)", () => {
		const line = shellLine({ cwd: "/r", pathPrefix: "/b", env: {}, raw: 'tail -f "$TMPDIR"/warden-viewer/*.log' });
		expect(line).toBe(`cd /r && export PATH=/b:"$PATH" && hash -r && tail -f "$TMPDIR"/warden-viewer/*.log`);
	});
});

describe("appleScriptString", () => {
	test("escapes backslashes and double quotes", () => {
		expect(appleScriptString(`say "hi" \\ bye`)).toBe(`"say \\"hi\\" \\\\ bye"`);
	});
});

describe("terminalPlan", () => {
	const line = "echo hi";

	test("inside Orca: a new focused Orca tab in this worktree", () => {
		const plan = terminalPlan({
			env: { ORCA_CLI_COMMAND: "/Applications/Orca.app/Contents/Resources/bin/orca" },
			platform: "darwin",
			cwd: "/repo",
			title: "view",
			line,
		});
		expect(plan).toEqual({
			kind: "orca",
			argv: [
				"/Applications/Orca.app/Contents/Resources/bin/orca",
				"terminal",
				"create",
				"--worktree",
				"path:/repo",
				"--title",
				"view",
				"--command",
				line,
				"--focus",
				"--json",
			],
		});
	});

	test("Orca is detected by its bundle id when ORCA_CLI_COMMAND is missing", () => {
		const plan = terminalPlan({
			env: { __CFBundleIdentifier: "com.stablyai.orca" },
			platform: "darwin",
			cwd: "/repo",
			title: "t",
			line,
		});
		expect(plan.kind).toBe("orca");
		expect(plan.kind === "orca" && plan.argv[0]).toBe("orca");
	});

	test("iTerm: a new window that types the line", () => {
		const plan = terminalPlan({ env: { TERM_PROGRAM: "iTerm.app" }, platform: "darwin", cwd: "/r", title: "t", line });
		expect(plan.kind).toBe("iterm");
		expect(plan.kind === "iterm" && plan.argv.join(" ")).toContain('write text "echo hi"');
	});

	test("any other macOS terminal: Terminal.app do script", () => {
		const plan = terminalPlan({ env: { TERM_PROGRAM: "ghostty" }, platform: "darwin", cwd: "/r", title: "t", line });
		expect(plan.kind).toBe("terminal-app");
		expect(plan.kind === "terminal-app" && plan.argv.join(" ")).toContain('do script "echo hi"');
	});

	test("not macOS and not Orca: print the line for the user to run", () => {
		expect(terminalPlan({ env: {}, platform: "linux", cwd: "/r", title: "t", line })).toEqual({ kind: "print", line });
	});

	test("REMOTE_SIMS_TERMINAL=print forces printing", () => {
		const plan = terminalPlan({
			env: { REMOTE_SIMS_TERMINAL: "print", ORCA_CLI_COMMAND: "orca" },
			platform: "darwin",
			cwd: "/r",
			title: "t",
			line,
		});
		expect(plan).toEqual({ kind: "print", line });
	});
});
