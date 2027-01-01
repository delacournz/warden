import { type AsyncResult, ok } from "@delacour/warden-types/result";
import { z } from "zod";
import { type Exec, withDirOf } from "../exec";
import type { Warden } from "./find-warden";

type Env = Record<string, string | undefined>;
type Deps = { exec: Exec; env: Env };

const TIMEOUT_MS = 10_000;
/** Shutting a device down takes seconds, more on a busy Mac. */
const RELEASE_TIMEOUT_MS = 80_000;

const queueSchema = z.object({
	queue: z.array(z.object({ label: z.string().optional(), position: z.number().nullish() })),
});
const releaseSchema = z.object({ notes: z.array(z.string()) });

function readAs<T>(schema: z.ZodType<T>, text: string): T | undefined {
	try {
		return schema.safeParse(JSON.parse(text)).data;
	} catch {
		return undefined;
	}
}

async function run(deps: Deps, warden: Warden, args: readonly string[], timeoutMs = TIMEOUT_MS): AsyncResult<string> {
	const argv = [...warden.argv, ...args, "--json"];
	const { code, stdout, stderr } = await deps.exec(argv, { env: withDirOf(deps.env, warden.argv[0]), timeoutMs });
	return code === 0
		? ok(stdout)
		: { success: false, error: stderr.trim() || `warden ${args[0]} exited with code ${code}` };
}

/** Extends a lease by its TTL. Only for leases this plugin started: warden does not check whose lease an id is. */
export async function heartbeat(deps: Deps, warden: Warden, leaseId: string): AsyncResult<null> {
	const beat = await run(deps, warden, ["heartbeat", leaseId]);
	return beat.success ? ok(null) : beat;
}

/** Gives a lease back and shuts its device down. Only for leases this plugin started. `notes`: what was left running. */
export async function releaseAndShutDown(
	deps: Deps,
	warden: Warden,
	leaseId: string
): AsyncResult<{ notes: string[] }> {
	const released = await run(deps, warden, ["release", leaseId, "--shutdown"], RELEASE_TIMEOUT_MS);
	return released.success ? ok({ notes: readAs(releaseSchema, released.data)?.notes ?? [] }) : released;
}

/** Where a claim waits in warden's boot queue, or undefined when it does not (or warden cannot say). */
export async function queuePlace(
	deps: Deps,
	warden: Warden,
	label: string
): Promise<{ position?: number } | undefined> {
	const listed = await run(deps, warden, ["queue"]);
	const row = listed.success && readAs(queueSchema, listed.data)?.queue.find((entry) => entry.label === label);
	if (!row) return undefined;
	return typeof row.position === "number" ? { position: row.position } : {};
}

/**
 * Whether this warden has the live views the panel shows, a folder's lease included. A warden without the command
 * answers with its command list and exit code 0, so only the command's own help counts.
 */
export async function hasLiveViews(deps: Deps, warden: Warden): Promise<boolean> {
	const options = { env: withDirOf(deps.env, warden.argv[0]), timeoutMs: TIMEOUT_MS };
	const { code, stdout } = await deps.exec([...warden.argv, "stream", "--help"], options);
	return code === 0 && stdout.includes("Usage: warden stream ") && /^\s+--force\b/m.test(stdout);
}

/** `childEnv` plus the agent the claim is for. warden would put a CI run before either, and a CI lease has no owner here. */
export function claimEnv(env: Env, sessionId: string | undefined): Env {
	const { CI: _ci, GITHUB_ACTIONS: _actions, ...rest } = env;
	return sessionId ? { ...rest, WARDEN_SESSION_ID: sessionId } : rest;
}
