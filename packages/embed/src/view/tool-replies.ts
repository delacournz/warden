import { ok, type Result } from "@delacour/warden-types/result";
import { PICTURES_META, type ViewError, type ViewStart } from "../device-view";

/** What the view reads of a tool's result, however the host passed it on. */
export type ToolReply = { content?: unknown; structuredContent?: unknown; _meta?: unknown; isError?: boolean };

type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown): Fields | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : undefined;

function textOf(reply: ToolReply): string {
	const first = Array.isArray(reply.content) ? fieldsOf(reply.content[0]) : undefined;
	return typeof first?.text === "string" ? first.text : "";
}

function errorOf(reply: ToolReply): ViewError {
	const text = textOf(reply);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = undefined;
	}
	const error = fieldsOf(fieldsOf(reply.structuredContent)?.error) ?? fieldsOf(fieldsOf(parsed)?.error);
	if (typeof error?.code === "string" && typeof error.message === "string") return error as ViewError;
	return { code: "INTERNAL", message: text.slice(0, 300) || "the app gave no answer the view understands" };
}

/** One of the view's own calls, as the server meant it. */
export function replyOf<T>(reply: ToolReply): Result<T, ViewError> {
	const data = fieldsOf(reply.structuredContent);
	if (reply.isError === true || data === undefined) return { success: false, error: errorOf(reply) };
	const pictures = fieldsOf(reply._meta)?.[PICTURES_META];
	return ok((pictures === undefined ? data : { ...data, pictures }) as T);
}

/** `device_view`'s result, or why there is nothing to show. */
export function startOf(reply: ToolReply): Result<ViewStart, string> {
	if (reply.isError === true) return { success: false, error: errorOf(reply).message };
	const start = fieldsOf(reply.structuredContent);
	const known = (start?.kind === "device" || start?.kind === "list") && typeof start.token === "string";
	return known ? ok(start as ViewStart) : { success: false, error: "This app did not pass the device on to its view." };
}
