/**
 * PreToolUse hook (Bash). Denies the repo's "never" process rules before the command runs, with a
 * reason that says what to do instead: bare `gh signoff`, `--no-verify`, pushing `main`, and
 * hand-running the version/release scripts. Everything else exits 0 silently. Wired in
 * `.claude/settings.json`. `decide` is pure and unit tested in `guard.test.ts`.
 *
 * The parser is a small quote- and heredoc-aware splitter, not a shell: words inside quoted
 * strings (commit messages, `echo "gh signoff"`) and heredoc bodies are never treated as commands.
 * `sh|bash|zsh -c '<cmd>'` is unwrapped and checked recursively.
 */

export type Decision = { decision: "allow" } | { decision: "deny"; reason: string };

const SHELLS = new Set(["sh", "bash", "zsh"]);
const WRAPPERS = new Set(["env", "sudo", "command", "exec", "time", "nice", "nohup", "builtin"]);
const MAX_DEPTH = 3;

type ParseState = {
	segments: string[][];
	words: string[];
	word: string;
	inWord: boolean;
	heredocs: string[];
};

function endWord(st: ParseState): void {
	if (st.inWord) st.words.push(st.word);
	st.word = "";
	st.inWord = false;
}

function endSegment(st: ParseState): void {
	endWord(st);
	if (st.words.length > 0) st.segments.push(st.words);
	st.words = [];
}

function addToWord(st: ParseState, text: string): void {
	st.word += text;
	st.inWord = true;
}

/** Each reader consumes the construct at `i` and returns the next index, or null when it does not apply. */
type Reader = (command: string, i: number, st: ParseState) => number | null;

const readBackslash: Reader = (command, i, st) => {
	if (command[i] !== "\\" || i + 1 >= command.length) return null;
	addToWord(st, command[i + 1] as string);
	return i + 2;
};

const readSingleQuoted: Reader = (command, i, st) => {
	if (command[i] !== "'") return null;
	const end = command.indexOf("'", i + 1);
	const stop = end === -1 ? command.length : end;
	addToWord(st, command.slice(i + 1, stop));
	return stop + 1;
};

const readDoubleQuoted: Reader = (command, i, st) => {
	if (command[i] !== '"') return null;
	let j = i + 1;
	while (j < command.length && command[j] !== '"') {
		if (command[j] === "\\" && j + 1 < command.length) j++;
		st.word += command[j];
		j++;
	}
	st.inWord = true;
	return j + 1;
};

/** The heredoc delimiter starting at `j` (quotes and backslashes dropped) and the index after it. */
function readHeredocDelimiter(command: string, start: number): { delimiter: string; end: number } {
	let j = start;
	if (command[j] === "-") j++;
	while (command[j] === " " || command[j] === "\t") j++;
	let delimiter = "";
	while (j < command.length && !/[\s;&|<>()]/.test(command[j] as string)) {
		if (command[j] !== "'" && command[j] !== '"' && command[j] !== "\\") delimiter += command[j];
		j++;
	}
	return { delimiter, end: j };
}

const readHeredocStart: Reader = (command, i, st) => {
	if (command[i] !== "<" || command[i + 1] !== "<" || command[i + 2] === "<") return null;
	endWord(st);
	const { delimiter, end } = readHeredocDelimiter(command, i + 2);
	if (delimiter) st.heredocs.push(delimiter);
	return end;
};

/** Index after the heredoc bodies that begin at `i`, one delimiter line each. */
function skipHeredocBodies(command: string, start: number, delimiters: string[]): number {
	let i = start;
	for (const delimiter of delimiters) {
		while (i < command.length) {
			const eol = command.indexOf("\n", i);
			const line = command.slice(i, eol === -1 ? command.length : eol);
			i = eol === -1 ? command.length : eol + 1;
			if (line.trim() === delimiter) break;
		}
	}
	return i;
}

const readNewline: Reader = (command, i, st) => {
	if (command[i] !== "\n") return null;
	endSegment(st);
	return skipHeredocBodies(command, i + 1, st.heredocs.splice(0));
};

const readOperator: Reader = (command, i, st) => {
	const ch = command[i] as string;
	if (ch !== ";" && ch !== "|" && ch !== "&" && ch !== "(" && ch !== ")") return null;
	endSegment(st);
	let j = i + 1;
	while (command[j] === ch && (ch === "|" || ch === "&")) j++;
	return j;
};

const readBlank: Reader = (command, i, st) => {
	if (command[i] !== " " && command[i] !== "\t") return null;
	endWord(st);
	return i + 1;
};

const READERS: readonly Reader[] = [
	readBackslash,
	readSingleQuoted,
	readDoubleQuoted,
	readHeredocStart,
	readNewline,
	readOperator,
	readBlank,
];

/** The index after the construct at `i`; a plain character joins the current word. */
function step(command: string, i: number, st: ParseState): number {
	for (const read of READERS) {
		const next = read(command, i, st);
		if (next !== null) return next;
	}
	addToWord(st, command[i] as string);
	return i + 1;
}

/** Splits a command line into segments of unquoted words, honouring quotes and heredocs. */
export function parseSegments(command: string): string[][] {
	const st: ParseState = { segments: [], words: [], word: "", inWord: false, heredocs: [] };
	let i = 0;
	while (i < command.length) i = step(command, i, st);
	endSegment(st);
	return st.segments;
}

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Drops leading `VAR=x` assignments and wrapper commands (`env`, `sudo`, `time`, ...). */
function stripPrefix(words: string[]): string[] {
	let rest = words;
	for (;;) {
		const head = rest[0];
		if (head === undefined) return rest;
		if (ENV_ASSIGN.test(head) || WRAPPERS.has(head)) {
			rest = rest.slice(1);
			continue;
		}
		return rest;
	}
}

const GIT_GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

/** The git subcommand and its arguments, past global options like `-C path`. */
function gitSub(args: string[]): { sub: string; rest: string[] } | null {
	let i = 0;
	while (i < args.length) {
		const a = args[i] as string;
		if (GIT_GLOBAL_WITH_VALUE.has(a)) i += 2;
		else if (a.startsWith("-")) i++;
		else return { sub: a, rest: args.slice(i + 1) };
	}
	return null;
}

const COMMIT_VALUE_FLAGS = new Set([
	"-m",
	"-F",
	"-C",
	"-c",
	"-t",
	"-S",
	"--message",
	"--file",
	"--author",
	"--date",
	"--template",
	"--reuse-message",
	"--reedit-message",
	"--cleanup",
]);
const PUSH_VALUE_FLAGS = new Set([
	"--repo",
	"--receive-pack",
	"--exec",
	"-o",
	"--push-option",
	"--force-with-lease-value",
]);

const deny = (reason: string): Decision => ({ decision: "deny", reason });

const NO_VERIFY =
	"Hooks are the repo's gate: do not bypass them with --no-verify (or `git commit -n`). Read the failing hook output, fix the cause, and commit or push again.";
const MAIN_PUSH =
	"Never push `main`: it is a release pointer that only .github/workflows/promote.yml moves, as a fast-forward to a develop commit. Push your feature branch and open a PR into `develop`.";
const VERSIONS =
	"Versions are owned by changesets and the version PR that version.yml opens on develop. Add a `.changeset/<slug>.md` instead (`bun run changeset:check` verifies) and never run version/release locally; `bun run release` is break-glass for a CI outage and only on an explicit user request.";
const SIGNOFF =
	"Bare `gh signoff` attests without running any check. Run `bun run signoff` (see the `signoff` skill); it runs the checks the diff needs and writes the statuses.";

/** Denies `--no-verify` and bundled short `-n` in `git commit` arguments. */
function checkCommit(rest: string[]): Decision {
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i] as string;
		if (a === "--no-verify") return deny(NO_VERIFY);
		if (COMMIT_VALUE_FLAGS.has(a)) {
			i++;
			continue;
		}
		if (/^-[A-Za-z]+$/.test(a) && a.includes("n")) return deny(NO_VERIFY);
	}
	return { decision: "allow" };
}

/** Whether a `git push` refspec updates `main` on the remote. */
function pushesMain(refspec: string): boolean {
	const ref = refspec.replace(/^\+/, "");
	const dest = ref.includes(":") ? ref.slice(ref.lastIndexOf(":") + 1) : ref;
	return dest === "main" || dest === "refs/heads/main";
}

/** Denies `--no-verify` and any refspec that pushes `main`. */
function checkPush(rest: string[]): Decision {
	let positional = 0;
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i] as string;
		if (a === "--no-verify") return deny(NO_VERIFY);
		if (PUSH_VALUE_FLAGS.has(a)) {
			i++;
			continue;
		}
		if (a.startsWith("-")) continue;
		positional++;
		if (positional === 1) continue; // the remote
		if (pushesMain(a)) return deny(MAIN_PUSH);
	}
	return { decision: "allow" };
}

function checkGit(args: string[]): Decision {
	const parsed = gitSub(args);
	if (!parsed) return { decision: "allow" };
	if (parsed.sub === "commit") return checkCommit(parsed.rest);
	if (parsed.sub === "push") return checkPush(parsed.rest);
	return { decision: "allow" };
}

const BUN_VALUE_FLAGS = new Set([
	"--cwd",
	"--filter",
	"-F",
	"--workspace",
	"--shell",
	"--env-file",
	"--preload",
	"-r",
	"--config",
	"-c",
]);

const PACKAGE_RUNNERS = new Set(["bun", "bunx", "npx", "pnpm", "npm", "yarn"]);
const SCRIPT_RUNNERS = new Set(["bun", "npm", "pnpm", "yarn"]);

/** Index of the first non-flag argument at or after `from`, skipping flag values. */
function skipFlags(args: string[], from: number): number {
	let i = from;
	while (i < args.length && args[i]?.startsWith("-")) i += BUN_VALUE_FLAGS.has(args[i] as string) ? 2 : 1;
	return i;
}

/** The script a `bun|npm|pnpm|yarn [run] <script>` invocation names. */
function scriptName(args: string[]): string | undefined {
	let i = skipFlags(args, 0);
	const script = args[i];
	if (script !== "run" && script !== "run-script") return script;
	i = skipFlags(args, i + 1);
	return args[i];
}

function checkBunLike(runner: string, args: string[]): Decision {
	if (PACKAGE_RUNNERS.has(runner)) {
		const idx = args.indexOf("changeset");
		if (idx !== -1 && args[idx + 1] === "version") return deny(VERSIONS);
	}
	if (SCRIPT_RUNNERS.has(runner)) {
		const script = scriptName(args);
		if (script === "version" || script === "release") return deny(VERSIONS);
		if (runner === "bun" && script !== undefined && /(^|\/)apps\/cli\/scripts\/release\.ts$/.test(script))
			return deny(VERSIONS);
	}
	return { decision: "allow" };
}

function checkWords(words: string[], depth: number): Decision {
	const w = stripPrefix(words);
	const cmd = w[0];
	if (cmd === undefined) return { decision: "allow" };
	const bin = cmd.slice(cmd.lastIndexOf("/") + 1);
	const args = w.slice(1);

	if (SHELLS.has(bin) && depth < MAX_DEPTH) {
		const c = args.findIndex((a) => /^-[a-z]*c$/.test(a));
		const inner = c === -1 ? undefined : args[c + 1];
		if (inner !== undefined) return decide(inner, depth + 1);
	}
	if (bin === "gh" && args[0] === "signoff") {
		const sub = args[1];
		if (sub !== undefined && ["status", "check", "help", "--help", "-h"].includes(sub)) return { decision: "allow" };
		return deny(SIGNOFF);
	}
	if (bin === "git") return checkGit(args);
	return checkBunLike(bin, args);
}

/** Decides whether a Bash command may run. Pure: no I/O. */
export function decide(command: string, depth = 0): Decision {
	for (const words of parseSegments(command)) {
		const result = checkWords(words, depth);
		if (result.decision === "deny") return result;
	}
	return { decision: "allow" };
}

type HookInput = {
	tool_name?: string;
	tool_input?: { command?: string };
};

if (import.meta.main) {
	let input: HookInput = {};
	try {
		input = JSON.parse(await Bun.stdin.text()) as HookInput;
	} catch {
		process.exit(0);
	}
	const command = input.tool_input?.command ?? "";
	if (input.tool_name === "Bash" && command.length > 0) {
		const result = decide(command);
		if (result.decision === "deny") {
			console.log(
				JSON.stringify({
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						permissionDecision: "deny",
						permissionDecisionReason: result.reason,
					},
				})
			);
		}
	}
}
