/**
 * Opening a command in a fresh terminal: pure planning (what to spawn) kept apart from spawning it, so the
 * choice of terminal is testable. Long-running steps (`warden view`, `host attach`, `tail -f`) go there so
 * Ctrl-C in them never kills the menu.
 */

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** One POSIX shell word: bare when it is safe, else single-quoted with embedded quotes escaped. */
export function shellQuote(word: string): string {
	if (word !== "" && SAFE_WORD.test(word)) return word;
	return `'${word.replaceAll("'", `'\\''`)}'`;
}

export type ShellLineInput = {
	cwd: string;
	/** put first on PATH, so `warden` is the linked checkout */
	pathPrefix: string;
	env: Readonly<Record<string, string>>;
} & ({ argv: readonly string[]; raw?: undefined } | { raw: string; argv?: undefined });

/** The line typed into the new terminal's shell: cd, PATH + env, `hash -r`, then the command. */
export function shellLine(input: ShellLineInput): string {
	const exports = [
		`PATH=${shellQuote(input.pathPrefix)}:"$PATH"`,
		...Object.entries(input.env).map(([key, value]) => `${key}=${shellQuote(value)}`),
	].join(" ");
	const command = input.argv ? input.argv.map(shellQuote).join(" ") : input.raw;
	return `cd ${shellQuote(input.cwd)} && export ${exports} && hash -r && ${command}`;
}

/** An AppleScript string literal. */
export function appleScriptString(text: string): string {
	return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export type TerminalPlan =
	| { kind: "orca"; argv: string[] }
	| { kind: "iterm"; argv: string[] }
	| { kind: "terminal-app"; argv: string[] }
	| { kind: "print"; line: string };

export type TerminalPlanInput = {
	env: Readonly<Record<string, string | undefined>>;
	platform: NodeJS.Platform;
	cwd: string;
	title: string;
	line: string;
};

/**
 * Where a new terminal opens: an Orca tab in this worktree when running inside Orca, else a new iTerm window,
 * else Terminal.app on macOS, else nowhere (print the line). `REMOTE_SIMS_TERMINAL=print` forces printing.
 */
export function terminalPlan({ env, platform, cwd, title, line }: TerminalPlanInput): TerminalPlan {
	if (env.REMOTE_SIMS_TERMINAL === "print") return { kind: "print", line };
	const orca = env.ORCA_CLI_COMMAND ?? (env.__CFBundleIdentifier === "com.stablyai.orca" ? "orca" : undefined);
	if (orca) {
		return {
			kind: "orca",
			argv: [
				orca,
				"terminal",
				"create",
				"--worktree",
				`path:${cwd}`,
				"--title",
				title,
				"--command",
				line,
				"--focus",
				"--json",
			],
		};
	}
	if (platform !== "darwin") return { kind: "print", line };
	if (env.TERM_PROGRAM === "iTerm.app") {
		const script = [
			'tell application "iTerm"',
			"activate",
			"set w to (create window with default profile)",
			`tell current session of w to write text ${appleScriptString(line)}`,
			"end tell",
		];
		return { kind: "iterm", argv: ["osascript", ...script.flatMap((s) => ["-e", s])] };
	}
	const script = ['tell application "Terminal"', "activate", `do script ${appleScriptString(line)}`, "end tell"];
	return { kind: "terminal-app", argv: ["osascript", ...script.flatMap((s) => ["-e", s])] };
}
