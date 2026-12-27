import { z } from "zod";

const platform = z.enum(["ios", "android"]);
const endReason = z.enum(["released", "expired", "reassigned", "unknown"]);

const openSchema = z.object({
	leaseId: z.string(),
	deviceId: z.string(),
	platform,
	name: z.string(),
	workspaceId: z.string(),
	workspacePath: z.string(),
	input: z.enum(["ready", "device-hub"]),
	expiry: z.union([z.object({ kind: z.literal("at"), at: z.number() }), z.object({ kind: z.literal("held") })]),
	/** The lease is over and Orca has not confirmed the detach yet. */
	ending: z.object({ reason: endReason, at: z.number() }).optional(),
});

const endedSchema = z.object({
	leaseId: z.string(),
	deviceId: z.string(),
	platform,
	name: z.string(),
	workspaceId: z.string(),
	reason: endReason,
	endedAt: z.number(),
});

/** A device this plugin attached to a workspace, watched until its lease ends. */
export type OpenDevice = z.infer<typeof openSchema>;
export type EndedRecord = z.infer<typeof endedSchema>;
/** What survives a worker restart. */
export type SavedState = { open: OpenDevice[]; ended: EndedRecord[] };

function readable<T>(schema: z.ZodType<T>, value: unknown): T[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) => {
		const parsed = schema.safeParse(entry);
		return parsed.success ? [parsed.data] : [];
	});
}

/** Entry by entry: an entry an older version wrote must not hide a device that is still attached. */
export function parseSavedState(value: unknown): SavedState {
	const { open, ended } = z.object({ open: z.unknown(), ended: z.unknown() }).partial().safeParse(value).data ?? {};
	return { open: readable(openSchema, open), ended: readable(endedSchema, ended) };
}
