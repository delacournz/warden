import { defineCommand } from "../command";
import type { CommandContext } from "../context";

/**
 * `warden mcp`: an MCP server on stdio for agents that speak MCP rather than shell. Each tool calls the same function
 * as its CLI verb (`warden ui snapshot`, `warden dev logs`, `warden ui console`, …; the `ui_*` tools run the `warden ui`
 * command itself in process), so nothing here has behaviour of its own. stdout is the
 * protocol: nothing else may print there. The server exits with its client (stdin closed, stdout broken, a signal, or
 * the parent gone, polled every 2 s) so it never lingers as an orphan.
 */
export async function runMcp(ctx: CommandContext): Promise<number> {
	const [
		{ StdioServerTransport },
		{ createWardenMcp, serveWardenMcp },
		{ wardenTools },
		{ runUiInProcess },
		{ currentBuild },
	] = await Promise.all([
		import("@modelcontextprotocol/sdk/server/stdio.js"),
		import("../mcp/server"),
		import("../mcp/tools"),
		import("../mcp/ui-run"),
		import("../update/build-info"),
	]);
	const tools = wardenTools({
		now: ctx.now,
		ui: runUiInProcess(ctx),
		leaseOwner: (leaseId) => ctx.store().getLease(leaseId)?.owner,
	});
	const server = createWardenMcp(ctx.env, tools, currentBuild().version);
	await serveWardenMcp(server, new StdioServerTransport(), process);
	return 0;
}

export const mcpCommand = defineCommand({
	name: "mcp",
	group: "Setup",
	summary:
		"MCP server on stdio: drive a leased simulator / emulator (snapshot, press, fill, scroll, wait) and debug `warden dev` (Metro logs, console, network, eval, logpoints, profiles)",
	register: (cmd, ctx, done) => {
		cmd.action(async () => done(await runMcp(ctx)));
	},
});
