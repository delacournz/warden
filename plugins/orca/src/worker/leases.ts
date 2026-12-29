import { type AsyncResult, ok, type Result } from "@delacour/warden-types/result";
import { z } from "zod";
import { type Exec, withDirOf } from "../exec";
import type { Expiry, Platform } from "../protocol";
import type { Warden } from "./find-warden";

/** Who holds a lease, reduced to what can tie it to a workspace. */
export type LeaseOwner =
	| { kind: "session"; sessionId: string }
	/** No session id (a shell, or an agent warden does not recognise): only the folder it claimed in. */
	| { kind: "folder"; cwd: string }
	| { kind: "other" };

export type AgentLease = {
	leaseId: string;
	platform: Platform;
	/** The simulator's udid or the adb serial: what `orca emulator` takes. */
	deviceId: string;
	name: string;
	label?: string;
	/** Set when the device is not on this Mac: the other Mac, or warden cloud. */
	host?: string;
	physical: boolean;
	owner: LeaseOwner;
	expiry: Expiry;
};

/** Whether a process with this pid exists. */
export type PidAlive = (pid: number) => boolean;

const LIST_TIMEOUT_MS = 10_000;
const DEVICE_KINDS = ["device", "host-device", "remote-device"] as const;
const isDeviceKind = (kind: string) => DEVICE_KINDS.some((known) => known === kind);

const listSchema = z.object({
	leases: z.array(z.looseObject({ state: z.string(), resource: z.looseObject({ kind: z.string() }) })),
});

const leaseSchema = z.object({
	id: z.string(),
	resource: z.object({
		kind: z.enum(DEVICE_KINDS),
		platform: z.enum(["ios", "android"]),
		id: z.string(),
		name: z.string(),
		physical: z.unknown().optional(),
		host: z.string().optional(),
		expiresAt: z.number().optional(),
	}),
	owner: z.object({ kind: z.string(), sessionId: z.string().optional(), cwd: z.string().optional() }),
	heartbeatAt: z.number(),
	ttlMs: z.number(),
	pid: z.number().optional(),
	heartbeatMs: z.number().optional(),
	label: z.string().optional(),
});

function ownerOf(owner: z.infer<typeof leaseSchema>["owner"]): LeaseOwner {
	if (owner.kind === "agent" && owner.sessionId) return { kind: "session", sessionId: owner.sessionId };
	if (owner.kind === "user" && owner.cwd) return { kind: "folder", cwd: owner.cwd };
	return { kind: "other" };
}

/** warden gives up on a command's lease after this many missed beats once the command is gone. */
const LOST_HEARTBEATS = 3;

/**
 * Mirrors warden's own liveness rule: a lease with a pid lives as long as that process, whatever its ttl. Only a
 * command (`run`, `dev`, `e2e` …) records how often it beats; without that the pid is the shell `claim` was typed in.
 */
function expiryOf(lease: z.infer<typeof leaseSchema>, pidAlive: PidAlive): Expiry {
	const { pid, heartbeatMs, heartbeatAt, ttlMs } = lease;
	if (pid !== undefined && pidAlive(pid))
		return { kind: "held", by: heartbeatMs === undefined ? "terminal" : "command" };
	const left = pid !== undefined && heartbeatMs !== undefined ? Math.min(ttlMs, LOST_HEARTBEATS * heartbeatMs) : ttlMs;
	return { kind: "at", at: Math.min(heartbeatAt + left, lease.resource.expiresAt ?? Number.POSITIVE_INFINITY) };
}

function hostOf(resource: z.infer<typeof leaseSchema>["resource"]): string | undefined {
	switch (resource.kind) {
		case "device":
			return undefined;
		case "host-device":
			return resource.host ?? "another Mac";
		case "remote-device":
			return "warden cloud";
	}
}

function toLease(raw: z.infer<typeof leaseSchema>, pidAlive: PidAlive): AgentLease {
	const { resource } = raw;
	const host = hostOf(resource);
	return {
		leaseId: raw.id,
		platform: resource.platform,
		deviceId: resource.id,
		name: resource.name,
		...(raw.label ? { label: raw.label } : {}),
		...(host ? { host } : {}),
		physical: resource.physical !== undefined,
		owner: ownerOf(raw.owner),
		expiry: expiryOf(raw, pidAlive),
	};
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The live device leases in `warden ls --json`. A device lease it cannot read fails the whole list. */
export function parseLeases(stdout: string, pidAlive: PidAlive): Result<AgentLease[]> {
	const list = listSchema.safeParse(parseJson(stdout));
	if (!list.success) return { success: false, error: "warden ls did not print a lease list" };
	const devices = list.data.leases.filter((l) => l.state === "alive" && isDeviceKind(l.resource.kind));
	const parsed = z.array(leaseSchema).safeParse(devices);
	if (!parsed.success) return { success: false, error: "warden ls printed a device lease this plugin cannot read" };
	return ok(parsed.data.map((lease) => toLease(lease, pidAlive)));
}

/**
 * The worker's env without anything that would make warden take this call for an agent's, or read another store.
 * Calls made by the plugin send no telemetry.
 */
export function childEnv(env: Record<string, string | undefined>, wardenHome = ""): Record<string, string | undefined> {
	const kept = Object.entries(env).filter(([key]) => !/^(WARDEN|CLAUDE|CODEX)_/.test(key));
	return {
		...Object.fromEntries(kept),
		WARDEN_TELEMETRY_DISABLED: "1",
		...(wardenHome ? { WARDEN_HOME: wardenHome } : {}),
	};
}

export async function listLeases(
	deps: { exec: Exec; env: Record<string, string | undefined>; pidAlive: PidAlive },
	warden: Warden
): AsyncResult<AgentLease[]> {
	const env = withDirOf(deps.env, warden.argv[0]);
	const run = await deps.exec([...warden.argv, "ls", "--json"], { env, timeoutMs: LIST_TIMEOUT_MS });
	if (run.code !== 0) {
		return { success: false, error: run.stderr.trim() || `warden ls exited with code ${run.code}` };
	}
	return parseLeases(run.stdout, deps.pidAlive);
}
