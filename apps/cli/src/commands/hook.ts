import { processAlive } from "@delacour/warden-core/liveness";
import { backgroundAllowed, kickFarReleases, selfCommand, spawnDetached } from "../autogc";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { shutdownReleasedDevices } from "../device-shutdown";
import { type HookDeps, type HookResult, handleSessionEnd } from "../hooks/claude-pretool";
import type { HookName } from "../hooks/claude-settings";
import { errorMessage } from "../hooks/json";
import { mcpSessionHook } from "../hooks/mcp-session";

function hookDeps(ctx: CommandContext): HookDeps {
	return {
		store: ctx.store,
		now: ctx.now,
		pidAlive: processAlive,
		shutdown: (leases, owner) => shutdownReleasedDevices(ctx, leases, owner),
		sendOwed: () => kickFarReleases(ctx),
		endInBackground: (sessionId) => {
			if (!backgroundAllowed(ctx.env)) return false;
			spawnDetached([...selfCommand(), "release", "--session", sessionId, "--shutdown"], {
				...process.env,
				...ctx.env,
			});
			return true;
		},
	};
}

type ActiveHook = Exclude<HookName, "pretool">;

async function dispatch(ctx: CommandContext, name: ActiveHook, input: unknown): Promise<HookResult> {
	switch (name) {
		case "session-end":
			return handleSessionEnd(input, hookDeps(ctx));
		case "mcp-session":
			return mcpSessionHook(input);
	}
}

/**
 * Claude Code / Codex hook entry point. Only a live foreign lease exits 2; every warden failure exits 0.
 * Output is machine-read: no colour, spinners or prompts.
 */
async function hook(ctx: CommandContext, name: ActiveHook): Promise<number> {
	let input: unknown;
	try {
		input = JSON.parse(await ctx.readStdin());
	} catch (error) {
		ctx.err(`warden hook ${name}: bad stdin JSON (${errorMessage(error)}) — allowing`);
		return 0;
	}
	const result = await dispatch(ctx, name, input);
	if (result.stdout) ctx.out(result.stdout);
	if (result.stderr) ctx.err(result.stderr);
	return result.exitCode;
}

export const hookCommand = defineCommand({
	name: "hook",
	group: "Setup",
	summary:
		"Claude Code / Codex hooks: name the session on warden's MCP calls; on session end shut down what it booted + release its leases",
	register: (cmd, ctx, done) => {
		cmd
			.command("pretool", { hidden: true })
			.description("No-op, kept so a PreToolUse hook installed by an older warden keeps working")
			.action(() => done(0));
		cmd
			.command("session-end")
			.description("SessionEnd: shut down what the session booted + release its leases (reads hook JSON on stdin)")
			.action(async () => done(await hook(ctx, "session-end")));
		cmd
			.command("mcp-session")
			.description(
				"PreToolUse: add the session's id to a warden MCP tool call (reads hook JSON on stdin); never decides it"
			)
			.action(async () => done(await hook(ctx, "mcp-session")));
	},
});
