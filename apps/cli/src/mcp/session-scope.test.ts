import { afterEach, describe, expect, test } from "bun:test";
import type { Lease, Owner } from "@delacour/warden-core/types";
import { ok } from "@delacour/warden-types/result";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { type DevSessionRecord, writeDevSession } from "../dev-session";
import { type TestContext, testContext } from "../testing";
import { type RequestOwner, SESSION_ARG } from "./request-owner";
import { createWardenMcp } from "./server";
import { mayUseSession, type ToolDef, wardenTools } from "./tools";
import { runUiInProcess } from "./ui-run";

const contexts: TestContext[] = [];
afterEach(() => {
	for (const ctx of contexts.splice(0)) ctx.cleanup();
});

const SIM_A = "AAAAAAAA-0000-4000-8000-000000000001";
const SIM_B = "BBBBBBBB-0000-4000-8000-000000000002";

function context(env: Record<string, string | undefined> = {}): TestContext {
	const ctx = testContext([]);
	contexts.push(ctx);
	ctx.env = { ...ctx.env, WARDEN_HOME: ctx.cwd, ...env };
	return ctx;
}

async function connect(env: Record<string, string | undefined>, tools: readonly ToolDef[]): Promise<Client> {
	const server = createWardenMcp(env, tools, "0.0.0-test");
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const client = new Client({ name: "test", version: "1" });
	await client.connect(clientSide);
	return client;
}

const serve = (ctx: TestContext): Promise<Client> =>
	connect(
		ctx.env,
		wardenTools({ now: ctx.now, ui: runUiInProcess(ctx), leaseOwner: (id) => ctx.store().getLease(id)?.owner })
	);

type Reply = { isError: boolean; text: string; data: unknown };

/** How a host names the calling session: Codex in `_meta`, Claude Code through warden's hook in the arguments. */
type Host = "codex" | "claude";

async function call(
	client: Client,
	host: Host,
	session: string | undefined,
	name: string,
	args: Record<string, unknown> = {}
): Promise<Reply> {
	const result = await client.callTool({
		name,
		arguments: session !== undefined && host === "claude" ? { ...args, [SESSION_ARG]: session } : args,
		...(session !== undefined && host === "codex" ? { _meta: { threadId: session } } : {}),
	});
	const text = (result.content as { text: string }[])[0]?.text ?? "null";
	return { isError: result.isError === true, text, data: JSON.parse(text) };
}

const agent = (sessionId: string): Owner => ({ kind: "agent", sessionId, cwd: "/x" });

function lease(ctx: TestContext, owner: Owner, id: string): Lease {
	return ctx.db.insertLease(
		{ resource: { kind: "device", platform: "ios", id, name: `sim ${id[0]}` }, owner, ttlMs: 60_000 },
		ctx.now()
	);
}

function devSession(ctx: TestContext, leaseId: string, deviceId: string): void {
	const record: DevSessionRecord = {
		version: 1,
		leaseId,
		pid: process.pid,
		platform: "ios",
		deviceId,
		port: 8081,
		metroUrl: "http://127.0.0.1:8081",
		logDir: ctx.cwd,
		projectRoot: "/app",
		startedAt: new Date(0).toISOString(),
	};
	expect(writeDevSession(ctx.env, record).success).toBe(true);
}

describe("one server process, several sessions", () => {
	/** Answers with its owner, once `gate` opens: the calls really overlap. */
	function whoami(
		gate: Promise<void>,
		seen: { owner: RequestOwner; env: string | undefined; args: unknown }[]
	): ToolDef {
		return {
			name: "whoami",
			description: "who is calling",
			input: { n: z.number().optional() },
			run: async (env, args, owner) => {
				await gate;
				seen.push({ owner, env: env.WARDEN_SESSION_ID, args });
				return ok(owner);
			},
		};
	}

	for (const host of ["codex", "claude"] as const) {
		test(`${host}: overlapping calls keep their own owner and env`, async () => {
			const gate = Promise.withResolvers<void>();
			const seen: { owner: RequestOwner; env: string | undefined; args: unknown }[] = [];
			const env = { CLAUDE_CODE_SESSION_ID: "stale" };
			const client = await connect(env, [whoami(gate.promise, seen)]);
			const calls = ["s1", "s2", "s1", undefined].map((s, n) => call(client, host, s, "whoami", { n }));
			gate.resolve();
			const replies = await Promise.all(calls);
			expect(replies.map((r) => r.data)).toEqual(
				["s1", "s2", "s1", "stale"].map((sessionId) => ({ kind: "session", sessionId }))
			);
			expect(seen.map((s) => s.env)).toEqual(["s1", "s2", "s1", "stale"]);
			expect(seen.map((s) => s.args)).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }, { n: 3 }]);
			expect(env).toEqual({ CLAUDE_CODE_SESSION_ID: "stale" });
		});

		test(`${host}: a session drives its own device and is refused the other's`, async () => {
			const ctx = context({ CLAUDE_CODE_SESSION_ID: "stale" });
			const a = lease(ctx, agent("s1"), SIM_A);
			const b = lease(ctx, agent("s2"), SIM_B);
			const client = await serve(ctx);
			for (const [session, theirs] of [
				["s1", SIM_B],
				["s2", SIM_A],
			] as const) {
				for (const [tool, args] of [
					["ui_snapshot", {}],
					["ui_press", { target: "1 1" }],
					["ui_close", { release: true }],
					["ui_press", { target: "1 1", claim: true }],
				] as const) {
					const refused = await call(client, host, session, tool, { udid: theirs, ...args });
					expect(refused.data).toMatchObject({ error: { code: "device_foreign" } });
				}
			}
			expect(
				ctx.db
					.listLeases()
					.map((l) => l.id)
					.sort()
			).toEqual([a.id, b.id].sort());
			// no udid: the one device this session holds, never the other's
			expect((await call(client, host, "s1", "ui_close", { release: true })).isError).toBe(false);
			expect(ctx.db.listLeases().map((l) => l.id)).toEqual([b.id]);
			expect((await call(client, host, "s1", "ui_snapshot")).data).toMatchObject({
				error: { code: "no_device_leased" },
			});
		});

		test(`${host}: dev sessions of another session are not listed and refused by udid and lease id`, async () => {
			const ctx = context();
			const a = lease(ctx, agent("s1"), SIM_A);
			const b = lease(ctx, agent("s2"), SIM_B);
			devSession(ctx, a.id, SIM_A);
			devSession(ctx, b.id, SIM_B);
			const client = await serve(ctx);
			expect((await call(client, host, "s1", "dev_sessions")).data).toMatchObject([{ leaseId: a.id }]);
			expect((await call(client, host, "s2", "dev_sessions")).data).toMatchObject([{ leaseId: b.id }]);
			expect((await call(client, host, undefined, "dev_sessions")).data).toEqual([]);
			const args: Record<string, Record<string, unknown>> = {
				app_eval: { expression: "1" },
				logpoint_add: { location: "a.ts:1", expression: "x" },
				profile_start: { kind: "cpu" },
				profile_stop: { kind: "cpu" },
			};
			const scoped = wardenTools().filter((t) => "udid" in t.input);
			expect(scoped.length).toBeGreaterThan(15);
			for (const { name } of scoped) {
				for (const id of [SIM_B, b.id]) {
					const reply = await call(client, host, "s1", name, { udid: id, ...args[name] });
					expect([name, reply.data]).toMatchObject([name, { error: { code: "device_foreign" } }]);
				}
				// own session, no udid: found (no broker or Metro log here), not "ambiguous" with the other's
				const own = await call(client, host, "s1", name, args[name]);
				expect(own.text).not.toContain("device_foreign");
				expect(own.text).not.toContain("ambiguous");
			}
		});
	}

	test("only another session's dev session runs: every debug tool's hint names the missing hook, not just `warden dev`", async () => {
		const ctx = context({ CLAUDE_CODE_SESSION_ID: "before-clear" });
		devSession(ctx, lease(ctx, agent("after-clear"), SIM_A).id, SIM_A);
		const client = await serve(ctx);
		for (const [name, args] of [
			["metro_logs", {}],
			["app_console", {}],
			["logpoint_list", {}],
			["devtools_status", {}],
			["profile_status", {}],
		] as const) {
			const reply = await call(client, "claude", undefined, name, args);
			expect([name, reply.data]).toMatchObject([
				name,
				{ error: { hint: expect.stringContaining("warden install --claude") } },
			]);
		}
	});

	test("WARDEN_SESSION_ID in the server's env makes every caller that one session", async () => {
		const gate = Promise.resolve();
		const client = await connect({ WARDEN_SESSION_ID: "fixed" }, [whoami(gate, [])]);
		for (const host of ["codex", "claude"] as const) {
			expect((await call(client, host, "s1", "whoami")).data).toEqual({ kind: "session", sessionId: "fixed" });
		}
	});
});

describe("the reserved argument", () => {
	test("is in no tool's schema, and an error reply does not echo it", async () => {
		const client = await serve(context());
		const { tools } = await client.listTools();
		expect(JSON.stringify(tools)).not.toContain(SESSION_ARG);
		const result = await client.callTool({ name: "ui_press", arguments: { [SESSION_ARG]: "secret-id" } });
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result)).not.toContain("secret-id");
	});
});

describe("mayUseSession", () => {
	const me: RequestOwner = { kind: "session", sessionId: "s1" };
	const nobody: RequestOwner = { kind: "unidentified" };
	const user: Owner = { kind: "user", pid: 1, cwd: "/x" };

	test("another agent's never; a person's, CI's and an unleased one always", () => {
		expect(mayUseSession(me, agent("s1"))).toBe(true);
		expect(mayUseSession(me, agent("s2"))).toBe(false);
		expect(mayUseSession(nobody, agent("s2"))).toBe(false);
		for (const holder of [user, { kind: "ci", runId: "1" } as const, undefined]) {
			expect(mayUseSession(me, holder)).toBe(true);
			expect(mayUseSession(nobody, holder)).toBe(true);
		}
	});
});
