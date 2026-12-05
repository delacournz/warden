/**
 * PostToolUse hook (Bash). After a command that opens a PR or moves a PR head (`gh pr create`,
 * `git push`, `gh pr update-branch`), remind the agent that the new head has no `signoff` status
 * and must be signed off before the PR is called ready. Emits nothing for every other command.
 * `gh pr merge` is not matched: it ends the PR instead of moving its head. Wired in
 * `.claude/settings.json`; rule in `.claude/rules/signoff.md`; matcher tested in
 * `signoff-reminder.test.ts`.
 */

type HookInput = {
	tool_name?: string;
	tool_input?: { command?: string };
};

// Only a real invocation at command position, not the words inside an echo, grep or commit message.
const AT_COMMAND = String.raw`(?:^|[;&|(]\s*)`;
const PR_OPEN = new RegExp(`${AT_COMMAND}gh\\s+pr\\s+create\\b`, "m");
const HEAD_MOVED = new RegExp(`${AT_COMMAND}(?:git\\s+push\\b|gh\\s+pr\\s+update-branch\\b)`, "m");

export type Trigger = "opened" | "moved" | null;

/** Which signoff reminder, if any, a Bash command calls for. */
export function classify(command: string): Trigger {
	if (PR_OPEN.test(command)) return "opened";
	if (HEAD_MOVED.test(command)) return "moved";
	return null;
}

/** The PostToolUse `additionalContext` for a trigger. */
export function reminderFor(trigger: "opened" | "moved"): string {
	const why =
		trigger === "opened"
			? "A PR was just created. It is unmergeable until its head carries the `signoff` status."
			: "The branch head moved. Any `signoff` status on the previous SHA is gone.";
	return [
		why,
		"If this branch has an open PR into develop, load the `signoff` skill (.claude/skills/signoff) and run `bun run signoff` now (rule: .claude/rules/signoff.md).",
		"Do not report the PR as ready until `gh pr view --json statusCheckRollup` shows `signoff` SUCCESS on the current head.",
	].join(" ");
}

if (import.meta.main) {
	let input: HookInput = {};
	try {
		input = JSON.parse(await Bun.stdin.text()) as HookInput;
	} catch {
		process.exit(0);
	}
	const command = input.tool_input?.command ?? "";
	if (input.tool_name === "Bash" && command.length > 0) {
		const trigger = classify(command);
		if (trigger !== null) {
			console.log(
				JSON.stringify({
					hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: reminderFor(trigger) },
				})
			);
		}
	}
}
