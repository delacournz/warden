import { expect, test } from "bun:test";
import { PICTURES_META, type ViewError, type ViewStart } from "../device-view";
import { replyOf, startOf } from "./tool-replies";

test("a reply's pictures come from _meta, or from the structured content", () => {
	const pictures = { kind: "units", units: [] };
	const live = { state: "live", count: 0, dropped: 0 };
	expect(replyOf({ structuredContent: live, _meta: { [PICTURES_META]: pictures } })).toEqual({
		success: true,
		data: { ...live, pictures },
	});
	expect(replyOf({ structuredContent: { ...live, pictures } })).toEqual({ success: true, data: { ...live, pictures } });
	expect(replyOf({ structuredContent: live })).toEqual({ success: true, data: live });
});

test("a tool error keeps its code, from the structured content or the text", () => {
	const error: ViewError = { code: "NO_SESSION", message: "gone" };
	expect(replyOf({ isError: true, structuredContent: { error } })).toEqual({ success: false, error });
	const text = JSON.stringify({ error });
	expect(replyOf({ isError: true, content: [{ type: "text", text }] })).toEqual({ success: false, error });
});

test("an error or a reply in no known shape is INTERNAL, with the host's text", () => {
	const denied = replyOf({ isError: true, content: [{ type: "text", text: "tool not allowed" }] });
	expect(denied).toEqual({ success: false, error: { code: "INTERNAL", message: "tool not allowed" } });
	expect(replyOf({ content: [] })).toMatchObject({ success: false, error: { code: "INTERNAL" } });
});

test("device_view's result: a start, a refusal, or a host that passed nothing on", () => {
	const start: ViewStart = { kind: "device", token: "T", name: "n", platform: "ios", message: "m" };
	expect(startOf({ structuredContent: start })).toEqual({ success: true, data: start });
	const error = { code: "NOT_OWNER", message: "not yours" };
	expect(startOf({ isError: true, content: [{ type: "text", text: JSON.stringify({ error }) }] })).toEqual({
		success: false,
		error: "not yours",
	});
	expect(startOf({ content: [{ type: "text", text: "hi" }] }).success).toBe(false);
	expect(startOf({ structuredContent: { kind: "other", token: "T" } }).success).toBe(false);
});
