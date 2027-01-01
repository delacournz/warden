import { describe, expect, test } from "bun:test";
import { detectOwner } from "@delacour/warden-core/owner";
import { envForOwner, liftSessionArg, metaSession, requestOwner, SESSION_ARG, SESSION_META } from "./request-owner";

/**
 * Codex `_meta` shapes, written down from the Codex source (`core/src/mcp_tool_call.rs`,
 * `app-server/src/request_processors/mcp_processor.rs`). NOT captured from the running app.
 */
const CODEX_MODEL_CALL = {
	threadId: "thread-1",
	sessionId: "root-1",
	"x-codex-turn-metadata": { turn_id: "turn-1" },
	progressToken: 2,
};
const CODEX_VIEW_CALL = { threadId: "thread-1" };
/** `_meta` of a real Claude Code 2.1.357 `tools/call`: no session id in it. */
const CLAUDE_CALL = { "claudecode/toolUseId": "toolu_01", progressToken: 2 };

describe("metaSession", () => {
	test("Codex: the root session id wins over the thread id", () => {
		expect(metaSession(CODEX_MODEL_CALL)).toEqual({ sessionId: "root-1" });
	});

	test("Codex: a view's call carries only the thread id", () => {
		expect(metaSession(CODEX_VIEW_CALL)).toEqual({ sessionId: "thread-1" });
	});

	test("the id warden's Claude Code hook put in the call", () => {
		expect(metaSession({ ...CLAUDE_CALL, [SESSION_META]: "claude-1" })).toEqual({ sessionId: "claude-1" });
	});

	test("an id the host set beats the tool argument, which a model without the hook could write", () => {
		expect(metaSession({ ...CODEX_MODEL_CALL, [SESSION_META]: "made-up" })).toEqual({ sessionId: "root-1" });
	});

	test("missing, junk and non-string ids are no session", () => {
		for (const meta of [undefined, null, "x", [], {}, CLAUDE_CALL, { sessionId: 7, threadId: "" }, { threadId: {} }]) {
			expect(metaSession(meta)).toEqual({});
		}
		expect(metaSession({ sessionId: "", threadId: "t" })).toEqual({ sessionId: "t" });
	});

	test("the session's cwd from Codex's sandbox state, only when it is an absolute file URI", () => {
		const at = (sandboxCwd: unknown) => metaSession({ threadId: "t", "codex/sandbox-state": { sandboxCwd } });
		expect(at("file:///work/my%20app")).toEqual({ sessionId: "t", cwd: "/work/my app" });
		for (const bad of ["https://x/y", "work/app", "", 3, undefined, "file://host/share", "file:///a%2Fb"]) {
			expect(at(bad)).toEqual({ sessionId: "t" });
		}
	});
});

describe("requestOwner", () => {
	test("the request's id beats an inherited session env", () => {
		const env = { CLAUDE_CODE_SESSION_ID: "stale", CODEX_SESSION_ID: "other" };
		expect(requestOwner(env, CODEX_MODEL_CALL)).toEqual({ kind: "session", sessionId: "root-1" });
	});

	test("an explicit WARDEN_SESSION_ID beats the request", () => {
		expect(requestOwner({ WARDEN_SESSION_ID: "mine" }, CODEX_MODEL_CALL)).toEqual({
			kind: "session",
			sessionId: "mine",
		});
	});

	test("no id in the request: the server's session env, else unidentified", () => {
		expect(requestOwner({ CLAUDE_CODE_SESSION_ID: "env" }, CLAUDE_CALL)).toEqual({ kind: "session", sessionId: "env" });
		expect(requestOwner({}, CLAUDE_CALL)).toEqual({ kind: "unidentified" });
	});

	test("CI is no agent session, as for a shell call", () => {
		expect(requestOwner({ CI: "1", WARDEN_SESSION_ID: "w" }, CODEX_MODEL_CALL)).toEqual({ kind: "unidentified" });
	});
});

describe("envForOwner", () => {
	const owner = (env: Record<string, string | undefined>) => detectOwner({ env, pid: 1, ppid: 2, cwd: "/w" });

	test("a copy whose owner is the request's session; the server's env is untouched", () => {
		const env = { CLAUDE_CODE_SESSION_ID: "stale", PATH: "/bin" };
		const scoped = envForOwner(env, { kind: "session", sessionId: "s1" });
		expect(owner(scoped)).toMatchObject({ kind: "agent", sessionId: "s1" });
		expect(scoped.PATH).toBe("/bin");
		expect(env).toEqual({ CLAUDE_CODE_SESSION_ID: "stale", PATH: "/bin" });
	});

	test("unidentified: the env as it is", () => {
		expect(owner(envForOwner({ CI: "1" }, { kind: "unidentified" }))).toMatchObject({ kind: "ci" });
	});
});

describe("liftSessionArg", () => {
	const call = (args: unknown, meta?: Record<string, unknown>) => ({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "ui_press", arguments: args, ...(meta === undefined ? {} : { _meta: meta }) },
	});

	test("moves the reserved argument into _meta and keeps the rest", () => {
		expect(liftSessionArg(call({ target: "@e1", [SESSION_ARG]: "s1" }, CLAUDE_CALL))).toEqual(
			call({ target: "@e1" }, { ...CLAUDE_CALL, [SESSION_META]: "s1" })
		);
		expect(liftSessionArg(call({ [SESSION_ARG]: "s1" }))).toEqual(call({}, { [SESSION_META]: "s1" }));
	});

	test("a junk value is dropped, not passed on", () => {
		expect(liftSessionArg(call({ a: 1, [SESSION_ARG]: 5 }))).toEqual(call({ a: 1 }));
	});

	test("anything else is returned as it is", () => {
		for (const message of [call({ a: 1 }), call(undefined), { method: "tools/list" }, null, "x"]) {
			expect(liftSessionArg(message)).toBe(message);
		}
	});
});
