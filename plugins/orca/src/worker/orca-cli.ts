import { delimiter, join } from "node:path";
import { type AsyncResult, ok } from "@delacour/warden-types/result";
import { z } from "zod";
import type { Exec } from "../exec";
import type { DeviceError } from "../protocol";

const BUNDLED = "/Applications/Orca.app/Contents/Resources/bin/orca";
/** Attaching starts Orca's helper for the device; the rest answer at once. */
const ATTACH_TIMEOUT_MS = 60_000;
const TIMEOUT_MS = 15_000;

/** A workspace as Orca's plugin API gives it: its id, and its folder. */
export type TabWorkspace = { workspaceId: string; workspacePath: string };
export type TabTarget = TabWorkspace & { deviceId: string };
/** `unanswered`: Orca was asked and gave no answer. It does not cancel an attach, so the device can still show up. */
export type AttachResult = { success: true; data: null } | { success: false; error: DeviceError; unanswered: boolean };

/** `orca emulator`, limited to what this plugin may do: never `shutdown`. */
export type OrcaCli = {
	/**
	 * `focus` brings the Mobile Emulator tab to the front of its workspace: only for a click. Orca never switches
	 * workspace or raises its window for it. A device that is attached already is only shown.
	 */
	attach(target: TabTarget, options: { focus: boolean }): Promise<AttachResult>;
	/** Stops Orca's helper for the device. The device stays booted; one that is not attached, or gone, is fine. */
	detach(target: TabTarget): AsyncResult<null, DeviceError>;
	attachedDevices(workspace: TabWorkspace): AsyncResult<string[], DeviceError>;
};

export function findOrca(deps: {
	env: Record<string, string | undefined>;
	isFile: (path: string) => boolean;
	/** The `orcaPath` setting; empty when unset. */
	configured: string;
}): string | undefined {
	const onPath = (deps.env.PATH ?? "").split(delimiter).filter(Boolean);
	const candidates = deps.configured ? [deps.configured] : [BUNDLED, ...onPath.map((dir) => join(dir, "orca"))];
	return candidates.find(deps.isFile);
}

const refusalSchema = z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) });
const okSchema = z.object({ ok: z.literal(true) });
const attachSchema = z.object({ ok: z.literal(true), result: z.object({ attached: z.literal(true) }) });
const listSchema = z.object({
	ok: z.literal(true),
	result: z.object({ sessions: z.array(z.object({ deviceUdid: z.string() })) }),
});

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

type Failure = { success: false; error: DeviceError; unanswered: boolean; orcaCode?: string };
const failed = (message: string, unanswered: boolean, orcaCode?: string): Failure => ({
	success: false,
	error: { code: "orca-failed", message },
	unanswered,
	...(orcaCode ? { orcaCode } : {}),
});

export function createOrcaCli(deps: {
	exec: Exec;
	env: Record<string, string | undefined>;
	/** The CLI's path, read on every call so a changed setting applies. */
	orca: () => string | undefined;
}): OrcaCli {
	async function run<T>(
		args: readonly string[],
		schema: z.ZodType<T>,
		timeoutMs: number
	): Promise<{ success: true; data: T } | Failure> {
		const orca = deps.orca();
		if (!orca) {
			return { success: false, error: { code: "no-orca", message: "The orca CLI was not found." }, unanswered: false };
		}
		const { stdout, stderr } = await deps.exec([orca, "emulator", ...args, "--json"], { env: deps.env, timeoutMs });
		const answer = parseJson(stdout);
		const parsed = schema.safeParse(answer);
		if (parsed.success) return ok(parsed.data);
		const refusal = refusalSchema.safeParse(answer).data?.error;
		if (refusal) return failed(refusal.message, false, refusal.code);
		return failed(stderr.trim() || `orca emulator ${args[0]} failed`, answer === undefined);
	}

	const done = (result: { success: true } | Failure) =>
		result.success ? ok(null) : { success: false as const, error: result.error };
	/** Orca's own ids are selectors; no path finds a folder workspace. A raw id embeds the path, which does the same. */
	const at = ({ workspaceId, workspacePath }: TabWorkspace) => [
		"--worktree",
		/^(identity|folder):/.test(workspaceId) ? workspaceId : `path:${workspacePath}`,
	];

	return {
		attach: async (target, { focus }) => {
			const args = ["attach", target.deviceId, ...at(target), ...(focus ? ["--focus"] : [])];
			const result = await run(args, attachSchema, ATTACH_TIMEOUT_MS);
			return result.success ? ok(null) : { success: false, error: result.error, unanswered: result.unanswered };
		},
		detach: async (target) =>
			done(await run(["kill", "--device", target.deviceId, ...at(target)], okSchema, TIMEOUT_MS)),
		attachedDevices: async (workspace) => {
			const listed = await run(["list", ...at(workspace)], listSchema, TIMEOUT_MS);
			if (listed.success) return ok(listed.data.result.sessions.map((session) => session.deviceUdid));
			if (listed.orcaCode === "selector_not_found") return ok([]);
			return { success: false, error: listed.error };
		},
	};
}
