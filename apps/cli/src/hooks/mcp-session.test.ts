import { describe, expect, test } from "bun:test";
import { SESSION_ARG } from "../mcp/session-arg";
import { MCP_SESSION_MATCHER, mcpSessionHook } from "./mcp-session";

/** The stdin of a real Claude Code 2.1.357 PreToolUse hook, ids shortened. */
const payload = (tool_name: string, tool_input: unknown = { target: "@e1" }) => ({
	session_id: "s1",
	transcript_path: "/t.jsonl",
	cwd: "/work",
	permission_mode: "default",
	hook_event_name: "PreToolUse",
	tool_name,
	tool_input,
	tool_use_id: "toolu_01",
	mcp_server: { name: "warden", source: "dynamic" },
});

const output = (raw: unknown) => {
	const result = mcpSessionHook(raw);
	expect(result.exitCode).toBe(0);
	return result.stdout === undefined ? undefined : (JSON.parse(result.stdout) as Record<string, unknown>);
};

describe("mcpSessionHook", () => {
	test("adds the session id to the whole tool input", () => {
		expect(output(payload("mcp__warden__ui_press", { target: "@e1", timeoutMs: 5 }))).toEqual({
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				updatedInput: { target: "@e1", timeoutMs: 5, [SESSION_ARG]: "s1" },
			},
		});
	});

	test("never decides the permission: no permissionDecision, no legacy decision", () => {
		const text = mcpSessionHook(payload("mcp__warden__ui_press")).stdout ?? "";
		expect(text).not.toContain("permissionDecision");
		expect(text).not.toContain('"decision"');
	});

	test("overwrites a value the model supplied", () => {
		expect(output(payload("mcp__warden__ui_press", { [SESSION_ARG]: "someone-else" }))).toMatchObject({
			hookSpecificOutput: { updatedInput: { [SESSION_ARG]: "s1" } },
		});
	});

	test("a tool with no input still gets the id", () => {
		expect(output(payload("mcp__warden__dev_sessions", undefined))).toMatchObject({
			hookSpecificOutput: { updatedInput: { [SESSION_ARG]: "s1" } },
		});
	});

	test("silent, exit 0, for another tool, another event, a missing session or junk", () => {
		for (const raw of [
			payload("mcp__github__get_warden__x"),
			payload("Bash", { command: "warden ls" }),
			payload("mcp__warden__ui_press", "text"),
			{ ...payload("mcp__warden__ui_press"), hook_event_name: "PostToolUse" },
			{ ...payload("mcp__warden__ui_press"), session_id: "" },
			{},
			null,
			"nope",
		]) {
			expect(mcpSessionHook(raw)).toEqual({ exitCode: 0 });
		}
	});

	test("the matcher takes a plain and a plugin-scoped warden server, nothing else", () => {
		const matcher = new RegExp(MCP_SESSION_MATCHER);
		for (const name of ["mcp__warden__ui_press", "mcp__plugin_warden_warden__ui_press"]) {
			expect(matcher.test(name)).toBe(true);
		}
		for (const name of ["Bash", "mcp__wardenx__a", "mcp__my_warden__a", "mcp__github__get_warden__x"]) {
			expect(matcher.test(name)).toBe(false);
		}
	});
});
