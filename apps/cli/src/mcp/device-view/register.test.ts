import { afterEach, describe, expect, test } from "bun:test";
import { PICTURES_META, VIEW_TOOLS, type ViewStart } from "@delacour/warden-embed/device-view";
import { ok } from "@delacour/warden-types/result";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createEmbedSessions } from "../../embed/sessions";
import { deltaUnit, fakeDevice, keyUnit, leaseFor, ME, OTHER } from "../../embed/sessions.testing";
import { testContext } from "../../testing";
import { SESSION_ARG } from "../request-owner";
import { createWardenMcp } from "../server";
import type { AppHost } from "./app-hosts";
import { MAX_PICTURE_CHARS, registerDeviceView } from "./register";
import { createDeviceViews } from "./service";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Meta = Record<string, unknown>;
type Reply = {
	isError?: boolean;
	content: { type: string; text: string }[];
	structuredContent?: Record<string, unknown>;
	_meta?: Meta;
};

async function serve(env: Record<string, string> = {}, hosts?: readonly AppHost[], still = new Uint8Array([1])) {
	const ctx = testContext([]);
	cleanups.push(ctx.cleanup);
	ctx.env = { ...ctx.env, ...env };
	const device = fakeDevice();
	const views = createDeviceViews(ctx, {
		sessions: createEmbedSessions(ctx, device.deps),
		claimedOwner: () => undefined,
		takeStill: async () => ok(still),
		readDrawn: async () => ok("portrait"),
	});
	cleanups.push(() => views.close());
	const server = createWardenMcp(ctx.env, [], "0.0.0-test");
	registerDeviceView(server, { ctx, views, page: "<html>view</html>", ...(hosts === undefined ? {} : { hosts }) });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(clientSide);
	const call = async (name: string, args: Meta, _meta?: Meta) =>
		(await client.callTool({ name, arguments: args, ...(_meta ? { _meta } : {}) })) as unknown as Reply;
	return { ctx, device, client, call };
}

const errorCode = (reply: Reply) =>
	reply.isError ? (JSON.parse(reply.content[0]?.text ?? "{}") as { error: { code: string } }).error.code : "ok";

/** `device_view` as session `me` calls it, then `device_open` with the token alone. */
async function openView({ call }: Awaited<ReturnType<typeof serve>>) {
	const shown = await call("device_view", {}, { threadId: "me" });
	const { token } = shown.structuredContent as ViewStart;
	const opened = await call(VIEW_TOOLS.open, { token, viewer: "v1", reason: "mount" });
	return { shown, token, sessionId: String(opened.structuredContent?.sessionId) };
}

describe("what a host sees", () => {
	test("device_view links the page; the view's own tools are for the app only and say so to a model", async () => {
		const { client } = await serve();
		const { tools } = await client.listTools();
		const { resources } = await client.listResources();
		const [page] = resources;
		const shown = tools.find((t) => t.name === "device_view");
		expect(page?.uri).toMatch(/^ui:\/\/warden\/device-[0-9a-f]{12}\.html$/);
		expect(page?.mimeType).toBe("text/html;profile=mcp-app");
		expect(shown?._meta).toMatchObject({ ui: { resourceUri: page?.uri }, "ui/resourceUri": page?.uri });
		const own = tools.filter((t) => t.name !== "device_view");
		expect(own.map((t) => t.name).sort()).toEqual(Object.values(VIEW_TOOLS).sort());
		for (const tool of own) {
			expect(tool._meta).toMatchObject({ ui: { visibility: ["app"] } });
			expect(tool.inputSchema.required).toContain("token");
			expect(tool.description).toContain("not for the model");
		}
	});

	test("the page is served without any CSP domain, also under an older build's address", async () => {
		const { client } = await serve();
		const { resources } = await client.listResources();
		for (const uri of [resources[0]?.uri ?? "", "ui://warden/device-000000000000.html"]) {
			const [content] = (await client.readResource({ uri })).contents;
			expect(content).toMatchObject({ uri, mimeType: "text/html;profile=mcp-app", text: "<html>view</html>" });
			expect(JSON.stringify(content?._meta)).not.toMatch(/csp|http/);
		}
	});

	test("the page asks to open beside the chat, where a host reads it: on the content itself", async () => {
		const { client } = await serve();
		const uri = (await client.listResources()).resources[0]?.uri ?? "";
		const [content] = (await client.readResource({ uri })).contents;
		expect(content?._meta).toMatchObject({ ui: { preferredDisplayMode: "fullscreen", prefersBorder: false } });
	});

	test("a host's own keys go beside the standard ones and never replace them", async () => {
		const host: AppHost = { id: "x", toolMeta: { "x/ui": 1, ui: "mine" }, resourceMeta: { "x/ui": 2 } };
		const { client } = await serve({}, [host]);
		const tool = (await client.listTools()).tools.find((t) => t.name === "device_view");
		expect(tool?._meta).toMatchObject({ "x/ui": 1, ui: { resourceUri: expect.any(String) } });
		expect((await client.listResources()).resources[0]?._meta).toMatchObject({ "x/ui": 2 });
	});
});

describe("who may see a device", () => {
	test("device_view belongs to the calling session, by request metadata or by the hook's argument", async () => {
		const { ctx, call } = await serve();
		const lease = leaseFor(ctx, { owner: ME });
		expect(errorCode(await call("device_view", { leaseId: lease.id }, { threadId: "me" }))).toBe("ok");
		expect(errorCode(await call("device_view", { leaseId: lease.id, [SESSION_ARG]: "me" }))).toBe("ok");
		expect(errorCode(await call("device_view", { leaseId: lease.id }, { threadId: "other" }))).toBe("NOT_OWNER");
		expect(errorCode(await call("device_view", { leaseId: lease.id }))).toBe("NOT_OWNER");
	});

	test("in CI nobody is a session, so a session id in the call opens nothing", async () => {
		const { ctx, call } = await serve({ CI: "1" });
		const lease = leaseFor(ctx, { owner: ME });
		expect(errorCode(await call("device_view", { leaseId: lease.id }, { threadId: "me" }))).toBe("NOT_OWNER");
	});

	test("the view's calls work by token alone, whoever the host says is calling", async () => {
		const served = await serve();
		leaseFor(served.ctx, { owner: ME });
		const { token, sessionId } = await openView(served);
		served.device.send(keyUnit(), deltaUnit());
		for (const meta of [undefined, { threadId: "someone else" }]) {
			const reply = await served.call(VIEW_TOOLS.frames, { token, sessionId, since: 0 }, meta);
			expect(reply.structuredContent).toMatchObject({ state: "live", count: 2 });
		}
	});

	test("claiming to be the owner does not replace the token", async () => {
		const served = await serve();
		leaseFor(served.ctx, { owner: ME });
		const { sessionId } = await openView(served);
		const forged = { sessionId, since: 0, owner: ME, [SESSION_ARG]: "me" };
		const meta = { threadId: "me", sessionId: "me" };
		expect(errorCode(await served.call(VIEW_TOOLS.frames, { ...forged, token: "guess" }, meta))).toBe("VIEW_EXPIRED");
		expect((await served.call(VIEW_TOOLS.frames, forged, meta)).isError).toBe(true);
	});

	test("the token is not in the text a model reads", async () => {
		const served = await serve();
		leaseFor(served.ctx, { owner: ME });
		const { shown, token } = await openView(served);
		expect(JSON.stringify(shown.content)).not.toContain(token);
		expect(shown.content[0]?.text).toContain("warden-iphone-1");
	});

	test("another session's devices are not even counted", async () => {
		const { ctx, call } = await serve();
		leaseFor(ctx, { owner: OTHER });
		const reply = await call("device_view", {}, { threadId: "me" });
		expect(reply.isError).toBeUndefined();
		expect(reply.structuredContent).toMatchObject({ kind: "list" });
		expect(reply.content[0]?.text).toContain("ui_open");
		expect(reply.content[0]?.text).not.toContain("warden-iphone-1");
	});
});

describe("pictures", () => {
	test("travel whole, past the cap of the model's tools, and out of the model's sight", async () => {
		const served = await serve({}, undefined, new Uint8Array(200_000).fill(7));
		leaseFor(served.ctx, { owner: ME });
		const { token, sessionId } = await openView(served);
		const reply = await served.call(VIEW_TOOLS.frames, { token, sessionId, since: 0, stills: true });
		const pictures = reply._meta?.[PICTURES_META] as { kind: string; data: string };
		expect(pictures.kind).toBe("still");
		expect(Buffer.from(pictures.data, "base64")).toHaveLength(200_000);
		expect(JSON.stringify(reply.content).length + JSON.stringify(reply.structuredContent).length).toBeLessThan(200);
	});

	test("a view whose host drops _meta gets them in the structured content", async () => {
		const served = await serve();
		leaseFor(served.ctx, { owner: ME });
		const { token, sessionId } = await openView(served);
		served.device.send(keyUnit());
		const reply = await served.call(VIEW_TOOLS.frames, { token, sessionId, since: 0, carrier: "structured" });
		expect(reply.structuredContent).toMatchObject({ count: 1, pictures: { kind: "units" } });
		expect(reply._meta?.[PICTURES_META]).toBeUndefined();
	});

	test("a reply over the hard limit is refused, not sent", async () => {
		const served = await serve({}, undefined, new Uint8Array(MAX_PICTURE_CHARS));
		leaseFor(served.ctx, { owner: ME });
		const { token, sessionId } = await openView(served);
		const reply = await served.call(VIEW_TOOLS.frames, { token, sessionId, since: 0, stills: true });
		expect(errorCode(reply)).toBe("TOO_LARGE");
		expect(MAX_PICTURE_CHARS).toBeLessThan(16 * 1024 * 1024);
	});
});

test("input goes in one call, in order; a frame without a type never reaches the device", async () => {
	const served = await serve();
	leaseFor(served.ctx, { owner: ME });
	const { token, sessionId } = await openView(served);
	const frames = [
		{ type: "touch", phase: "down", x: 1, y: 2 },
		{ type: "touch", phase: "up", x: 1, y: 2 },
	];
	expect((await served.call(VIEW_TOOLS.input, { token, sessionId, frames })).structuredContent).toEqual({
		refused: [],
	});
	expect(served.device.touches).toEqual(["down 1,2", "up"]);
	expect((await served.call(VIEW_TOOLS.input, { token, sessionId, frames: [{}] })).isError).toBe(true);
	expect((await served.call(VIEW_TOOLS.close, { token, sessionId })).structuredContent).toEqual({});
	expect(served.device.count("stop")).toBe(1);
});
