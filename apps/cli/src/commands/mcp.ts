import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import type { ProcessClaims } from "../mcp/device-view/claims";
import type { DeviceViews } from "../mcp/device-view/service";

/** Under the second the server has to stop: the streams must be torn down before the process exits. */
const STREAM_CLOSE_MS = 800;

/** The device view: its page and what serves it, or undefined (said on stderr) when this build has no page. */
async function openDeviceViews(
	ctx: CommandContext,
	claims: ProcessClaims
): Promise<{ page: string; views: DeviceViews } | undefined> {
	const [
		{ devicePage },
		{ createDeviceViews },
		{ createEmbedSessions },
		{ readDrawnWith, takeStillWith },
		{ openLeasedDriver },
		build,
	] = await Promise.all([
		import("../mcp/device-view/page"),
		import("../mcp/device-view/service"),
		import("../embed/sessions"),
		import("../mcp/device-view/still"),
		import("../stream/open-device"),
		import("../update/build-info"),
	]);
	const page = await devicePage(build.currentBuild());
	if (!page.success) {
		ctx.err(`warden mcp: no device view: ${page.error}`);
		return undefined;
	}
	const views = createDeviceViews(ctx, {
		sessions: createEmbedSessions(ctx, { closeWaitMs: STREAM_CLOSE_MS }),
		claimedOwner: claims.ownerOf,
		takeStill: takeStillWith(openLeasedDriver),
		readDrawn: readDrawnWith(openLeasedDriver),
	});
	return { page: page.data, views };
}

/**
 * `warden mcp`: an MCP server on stdio for agents that speak MCP rather than shell. Each tool calls the same function
 * as its CLI verb (`warden ui snapshot`, `warden dev logs`, `warden ui console`, …; the `ui_*` tools run the `warden ui`
 * command itself in process), so nothing here has behaviour of its own; the exception is `device_view`, a live view for
 * hosts that render MCP Apps (`mcp/device-view`), which has no CLI verb. stdout is the
 * protocol: nothing else may print there. The server exits with its client (stdin closed, stdout broken, a signal, or
 * the parent gone, polled every 2 s) so it never lingers as an orphan.
 */
export async function runMcp(ctx: CommandContext): Promise<number> {
	const [
		{ StdioServerTransport },
		{ createWardenMcp, serveWardenMcp },
		{ wardenTools },
		{ runUiInProcess },
		{ createProcessClaims },
		{ registerDeviceView },
		{ currentBuild },
	] = await Promise.all([
		import("@modelcontextprotocol/sdk/server/stdio.js"),
		import("../mcp/server"),
		import("../mcp/tools"),
		import("../mcp/ui-run"),
		import("../mcp/device-view/claims"),
		import("../mcp/device-view/register"),
		import("../update/build-info"),
	]);
	const claims = createProcessClaims();
	const tools = wardenTools({
		now: ctx.now,
		ui: runUiInProcess(ctx, claims.note),
		leaseOwner: (leaseId) => ctx.store().getLease(leaseId)?.owner,
	});
	const server = createWardenMcp(ctx.env, tools, currentBuild().version);
	const device = await openDeviceViews(ctx, claims);
	if (device) registerDeviceView(server, { ctx, ...device });
	await serveWardenMcp(server, new StdioServerTransport(), process, async () => device?.views.close());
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
