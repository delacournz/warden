import { createHash } from "node:crypto";
import {
	DEVICE_VIEW_TOOL,
	FRAME_CARRIERS,
	type FramesReply,
	OPEN_REASONS,
	PICTURES_META,
	VIEW_TOOLS,
	type ViewError,
} from "@delacour/warden-embed/device-view";
import { ok, type Result } from "@delacour/warden-types/result";
import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { resolveOwner } from "../../claim-flags";
import type { CommandContext } from "../../context";
import { envForOwner, requestOwner } from "../request-owner";
import { APP_HOSTS, type AppHost, withHostMeta } from "./app-hosts";
import type { ViewCaller } from "./grants";
import type { DeviceViews } from "./service";

const PAGE_MIME = "text/html;profile=mcp-app";

/**
 * The most base64 one reply carries. The view's replies skip the cap of the model's tools, but a host has a limit of
 * its own (one drops a stdio reply over 16 MiB without a word), so a bigger picture is an error the view can show.
 */
export const MAX_PICTURE_CHARS = 8_000_000;
/** more input than any gesture makes between two calls */
const MAX_INPUT_FRAMES = 200;

/** Every tool the device view adds to `warden mcp`. */
export const DEVICE_VIEW_TOOLS: readonly string[] = [DEVICE_VIEW_TOOL, ...Object.values(VIEW_TOOLS)];

/** A view's tool reply: a word of text, the data for the page, and pictures where no model reads them. */
type ViewReply = { text: string; data: Record<string, unknown>; meta?: Record<string, unknown> };

function respond(result: Result<ViewReply, ViewError>): CallToolResult {
	if (!result.success) {
		const { error } = result;
		return {
			isError: true,
			content: [{ type: "text", text: JSON.stringify({ error }) }],
			structuredContent: { error },
		};
	}
	const { text, data, meta } = result.data;
	return { content: [{ type: "text", text }], structuredContent: data, ...(meta === undefined ? {} : { _meta: meta }) };
}

const failure = (code: ViewError["code"], message: string) => ({ success: false as const, error: { code, message } });

function picturesReply(reply: FramesReply, carrier: "meta" | "structured"): Result<ViewReply, ViewError> {
	if (reply.state !== "live") return ok({ text: reply.state, data: reply });
	const { pictures, ...rest } = reply;
	const text = `${reply.count} pictures for the view`;
	if (pictures === undefined || reply.count === 0) return ok({ text, data: rest });
	const chars =
		pictures.kind === "still" ? pictures.data.length : pictures.units.reduce((sum, u) => sum + u.data.length, 0);
	if (chars > MAX_PICTURE_CHARS) return failure("TOO_LARGE", "the picture is too large to pass through this app");
	return carrier === "structured"
		? ok({ text, data: reply })
		: ok({ text, data: rest, meta: { [PICTURES_META]: pictures } });
}

export type DeviceViewOptions = {
	ctx: CommandContext;
	views: DeviceViews;
	/** the page, as `devicePage` made it */
	page: string;
	hosts?: readonly AppHost[];
};

/**
 * `device_view` and its page (`ui://warden/device-<hash>.html`, so a host's cache never outlives a build), plus the
 * tools only the page calls. `device_view` is the one place that asks who is calling. The page's tools are never told:
 * they get the arguments, and the token in them is what counts.
 */
export function registerDeviceView(server: McpServer, options: DeviceViewOptions): void {
	const { ctx, views, page, hosts = APP_HOSTS } = options;
	const hash = createHash("sha256").update(page).digest("hex").slice(0, 12);
	const uri = `ui://warden/device-${hash}.html`;
	// `fullscreen` opens the view in the side panel, beside the chat, without a click. An extension of `_meta.ui` that
	// Claude reads (claude.com/docs/connectors/building/mcp-apps/display-modes); a host that does not know it skips it
	const pageMeta = withHostMeta(hosts, "resourceMeta", {
		ui: { prefersBorder: false, preferredDisplayMode: "fullscreen" },
	});
	const pageConfig = { mimeType: PAGE_MIME, description: "warden's live device view", _meta: pageMeta };
	const read = (at: string) => ({ contents: [{ uri: at, mimeType: PAGE_MIME, text: page, _meta: pageMeta }] });
	server.registerResource("device-view", uri, pageConfig, () => read(uri));
	// a conversation from before an update still names that build's page: today's reads its results too
	server.registerResource(
		"device-view-any",
		new ResourceTemplate("ui://warden/device-{hash}.html", { list: undefined }),
		pageConfig,
		(at) => read(at.href)
	);

	/** Runs one call; a throw becomes an error reply, never a dropped connection. */
	const answer = async (work: () => Promise<Result<ViewReply, ViewError>>): Promise<CallToolResult> => {
		try {
			return respond(await work());
		} catch (error) {
			return respond(failure("INTERNAL", error instanceof Error ? error.message : String(error)));
		}
	};

	const callerOf = (meta: unknown): ViewCaller => {
		const caller = requestOwner(ctx.env, meta);
		if (caller.kind === "unidentified") return { kind: "process" };
		const { cwd = ctx.cwd } = caller;
		return { kind: "session", owner: resolveOwner({ ...ctx, cwd, env: envForOwner(ctx.env, caller) }) };
	};

	server.registerTool(
		DEVICE_VIEW_TOOL,
		{
			title: "Show device",
			description:
				"Show the user a live, interactive view of a simulator or emulator you leased, inside this chat (apps that render MCP Apps views; elsewhere run `warden view`). Call it when the user wants to see or try the device. It is for the user's eyes: to look at the screen yourself use ui_snapshot. Shows only devices of this session and claims nothing.",
			inputSchema: {
				udid: z.string().optional().describe("which leased device, when you hold several"),
				leaseId: z.string().optional().describe("the same, by lease id"),
			},
			annotations: { destructiveHint: false, openWorldHint: false },
			_meta: withHostMeta(hosts, "toolMeta", { ui: { resourceUri: uri }, "ui/resourceUri": uri }),
		},
		({ udid, leaseId }, extra) =>
			answer(async () => {
				const pick = { ...(udid === undefined ? {} : { udid }), ...(leaseId === undefined ? {} : { leaseId }) };
				const start = views.show(callerOf(extra._meta), pick);
				return start.success ? ok({ text: start.data.message, data: start.data }) : start;
			})
	);

	const token = z.string().min(1).max(100);
	const stream = { token, sessionId: z.string().min(1).max(100) };
	const appTool = <S extends z.ZodRawShape>(
		name: string,
		what: string,
		input: S,
		annotations: ToolAnnotations,
		run: (args: z.infer<z.ZodObject<S>>) => Promise<Result<ViewReply, ViewError>>
	) =>
		server.registerTool(
			name,
			{
				description: `${what} Called by the device view itself, not for the model: use the ui_* tools.`,
				inputSchema: input as z.ZodRawShape,
				annotations: { openWorldHint: false, ...annotations },
				_meta: { ui: { visibility: ["app"] } },
			},
			(args) => answer(() => run(args as z.infer<z.ZodObject<S>>))
		);

	appTool(VIEW_TOOLS.list, "Lists the devices a view may show.", { token }, { readOnlyHint: true }, async (args) => {
		const listed = views.list(args.token);
		return listed.success ? ok({ text: `${listed.data.devices.length} devices`, data: listed.data }) : listed;
	});
	appTool(
		VIEW_TOOLS.open,
		"Starts a view's stream.",
		{
			token,
			viewer: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
			reason: z.enum(OPEN_REASONS),
			stills: z.boolean().optional(),
		},
		{ destructiveHint: false },
		async ({ stills = false, ...args }) => {
			const opened = await views.open({ ...args, stills });
			return opened.success ? ok({ text: opened.data.state, data: opened.data }) : opened;
		}
	);
	appTool(
		VIEW_TOOLS.frames,
		"Waits for a view's next pictures.",
		{
			...stream,
			since: z.number().int().nonnegative(),
			carrier: z.enum(FRAME_CARRIERS).optional(),
			stills: z.boolean().optional(),
			needKey: z.boolean().optional(),
			turned: z.boolean().optional(),
		},
		{ readOnlyHint: true },
		async ({ carrier = "meta", stills = false, needKey = false, turned = false, ...args }) => {
			const reply = await views.frames({ ...args, stills, needKey, turned });
			return reply.success ? picturesReply(reply.data, carrier) : reply;
		}
	);
	appTool(
		VIEW_TOOLS.input,
		"Passes on what the user did in a view.",
		{ ...stream, frames: z.array(z.looseObject({ type: z.string() })).max(MAX_INPUT_FRAMES) },
		{ destructiveHint: false },
		async (args) => {
			const applied = await views.input(args);
			return applied.success ? ok({ text: "sent", data: applied.data }) : applied;
		}
	);
	appTool(VIEW_TOOLS.close, "Ends a view's stream.", stream, { destructiveHint: false }, async (args) => {
		const ended = await views.end(args);
		return ended.success ? ok({ text: "closed", data: {} }) : ended;
	});
}
