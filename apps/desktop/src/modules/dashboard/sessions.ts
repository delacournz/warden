import type { Platform } from "../../core/api/device.api.ts";

/**
 * `warden ls --json` lease owners (apps/cli, `@delacour/warden-core` `types.ts` `Owner`). Read defensively: the
 * CLI may be another version than this app.
 */
export type Owner =
	| { kind: "agent"; sessionId: string; cwd: string; repo?: string; worktree?: string }
	| { kind: "user"; pid: number; tty?: string; cwd: string; repo?: string; worktree?: string }
	| { kind: "ci"; runId: string }
	| { kind: "host"; machineId: string; user: string };

/** Who this app is to the CLI: its pid, or a session id where the CLI runs in WSL and cannot see that pid. */
export type AppOwner = { pid: number; session: string | null };

/** One device lease as the dashboard shows it. */
export type Session = {
	id: string;
	platform: Platform;
	device: string;
	/** a hosted device in warden's cloud (`warden claim --remote`), billed while it runs */
	hosted?: true;
	/** a warden host's name for `warden claim --host` leases; absent = this machine */
	host?: string;
	owner: string;
	/** taken by this app (`New session`): released without asking */
	mine: boolean;
	/** `ls` says `alive` (owner live, heartbeat fresh) */
	alive: boolean;
	label?: string;
	ageMs: number;
};

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
	return typeof v === "object" && v !== null;
}

function str(v: unknown): string | undefined {
	return typeof v === "string" ? v : undefined;
}

function num(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function platformOf(v: unknown): Platform | undefined {
	return v === "ios" || v === "android" ? v : undefined;
}

/** `{ key: value }` when `value` is set, else nothing to spread. */
function opt<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
	return value ? ({ [key]: value } as Record<K, string>) : {};
}

function parseAgent(v: Obj): Owner | undefined {
	const sessionId = str(v.sessionId);
	if (sessionId === undefined) return undefined;
	return { kind: "agent", sessionId, cwd: str(v.cwd) ?? "", ...opt("repo", str(v.repo)) };
}

function parseUser(v: Obj): Owner | undefined {
	const pid = num(v.pid);
	if (pid === undefined) return undefined;
	return { kind: "user", pid, cwd: str(v.cwd) ?? "", ...opt("tty", str(v.tty)), ...opt("repo", str(v.repo)) };
}

function parseOwner(v: unknown): Owner | undefined {
	if (!isObj(v)) return undefined;
	switch (v.kind) {
		case "agent":
			return parseAgent(v);
		case "user":
			return parseUser(v);
		case "ci":
			return { kind: "ci", runId: str(v.runId) ?? "?" };
		case "host":
			return { kind: "host", machineId: str(v.machineId) ?? "", user: str(v.user) ?? "?" };
		default:
			return undefined;
	}
}

function isApp(owner: Owner, app: AppOwner): boolean {
	if (owner.kind === "agent") return app.session !== null && owner.sessionId === app.session;
	return owner.kind === "user" && app.session === null && owner.pid === app.pid;
}

/** Who holds a lease, in a few words. */
export function ownerLabel(owner: Owner, app: AppOwner): string {
	if (isApp(owner, app)) return "this app";
	switch (owner.kind) {
		case "agent":
			return `agent ${owner.sessionId.slice(0, 8)}${owner.repo ? ` · ${owner.repo}` : ""}`;
		case "user":
			return owner.tty ? `terminal ${owner.tty.replace(/^\/dev\//, "")}` : `terminal (pid ${owner.pid})`;
		case "ci":
			return `CI run ${owner.runId}`;
		case "host":
			return `${owner.user}'s laptop (warden host)`;
	}
}

const DEVICE_KINDS: readonly unknown[] = ["device", "host-device", "remote-device"];

function parseSession(v: unknown, app: AppOwner, now: number): Session | undefined {
	if (!isObj(v) || !isObj(v.resource)) return undefined;
	const id = str(v.id);
	const r = v.resource;
	if (id === undefined || !DEVICE_KINDS.includes(r.kind)) return undefined;
	const platform = platformOf(r.platform);
	const device = str(r.name);
	const owner = parseOwner(v.owner);
	if (platform === undefined || device === undefined || owner === undefined) return undefined;
	const host = r.kind === "host-device" ? str(r.host) : undefined;
	const label = str(v.label);
	return {
		id,
		platform,
		device,
		...(host ? { host } : {}),
		...(r.kind === "remote-device" ? { hosted: true as const } : {}),
		owner: ownerLabel(owner, app),
		mine: isApp(owner, app),
		alive: v.state === "alive",
		...(label ? { label } : {}),
		ageMs: Math.max(0, now - (num(v.acquiredAt) ?? now)),
	};
}

/** `warden ls --json` → device sessions, newest first. Ports and builds are not sessions. */
export function parseSessions(doc: unknown, app: AppOwner, now: number): Session[] {
	if (!isObj(doc) || !Array.isArray(doc.leases)) return [];
	return doc.leases
		.map((l) => parseSession(l, app, now))
		.filter((s): s is Session => s !== undefined)
		.sort((a, b) => a.ageMs - b.ageMs);
}

export function formatAge(ms: number): string {
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** `dashboard_watch` says its `warden events --follow` stopped: subscribe again. */
export function isWatchEnded(v: unknown): boolean {
	return isObj(v) && v.watch === "ended";
}
