import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { processAlive } from "@delacour/warden-core/liveness";
import { wardenHome } from "@delacour/warden-core/store";
import { ok, type Result } from "@delacour/warden-types/result";

/**
 * What `warden dev` records about a running session so other processes (`dev logs`, the MCP server, `warden ui`) can
 * find it. Checked by hand, not zod: `warden dev --help` must load no zod (`startup.test.ts`).
 */
export type DevSessionRecord = {
	version: 1;
	/** the device lease id; also the directory name under `<WARDEN_HOME>/dev` */
	leaseId: string;
	/** the `warden dev` process; a dead pid makes the record stale */
	pid: number;
	platform: "ios" | "android";
	/** simulator udid / emulator serial (a `--host` session: the host's) */
	deviceId: string;
	/** `dev --host`: the host the device is on; Metro and the log are here */
	host?: string;
	port: number;
	metroUrl: string;
	/** where `metro.log` / `warden.log` / broker files live */
	logDir: string;
	projectRoot: string;
	/** ISO time the session became ready */
	startedAt: string;
	/** the CDP broker's Unix socket, once it is listening */
	brokerSocket?: string;
	/** where `warden dev enable|disable` reach this session (`dev-control.ts`) */
	controlSocket?: string;
};

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const positiveInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** `value` as a well-formed record, else undefined. */
export function parseDevSession(value: unknown): DevSessionRecord | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const r = value as Record<string, unknown>;
	const strings = [r.leaseId, r.deviceId, r.metroUrl, r.logDir, r.projectRoot, r.startedAt];
	if (r.version !== 1 || !strings.every(nonEmpty) || !positiveInt(r.pid) || !positiveInt(r.port)) return undefined;
	if (r.platform !== "ios" && r.platform !== "android") return undefined;
	if (r.brokerSocket !== undefined && !nonEmpty(r.brokerSocket)) return undefined;
	if (r.controlSocket !== undefined && !nonEmpty(r.controlSocket)) return undefined;
	if (r.host !== undefined && !nonEmpty(r.host)) return undefined;
	return {
		version: 1,
		leaseId: r.leaseId as string,
		pid: r.pid,
		platform: r.platform,
		deviceId: r.deviceId as string,
		port: r.port,
		metroUrl: r.metroUrl as string,
		logDir: r.logDir as string,
		projectRoot: r.projectRoot as string,
		startedAt: r.startedAt as string,
		...(nonEmpty(r.brokerSocket) ? { brokerSocket: r.brokerSocket } : {}),
		...(nonEmpty(r.controlSocket) ? { controlSocket: r.controlSocket } : {}),
		...(nonEmpty(r.host) ? { host: r.host } : {}),
	};
}

export type DevSessionErrorCode = "no_dev_session" | "ambiguous_dev_session" | "dev_session_io" | "device_foreign";

export type DevSessionError = { code: DevSessionErrorCode; message: string; hint?: string };

export type DevSessionDeps = {
	isAlive: (pid: number) => boolean;
	/** false = the caller may not use this session: never listed, `device_foreign` when named (unset = every one) */
	visible?: (session: DevSessionRecord) => boolean;
};

export type DevSessionQuery = {
	/** a session's device id, or its lease id (the only thing that tells two hosts' `emulator-5554` apart) */
	udid?: string;
	projectRoot?: string;
	/**
	 * for what only works on this Mac (controls, the broker): a `--host` session gives way to a local one. A named
	 * `udid` always prefers this Mac's: a host's emulator has the same serial as one here
	 */
	preferLocal?: true;
};

type Env = Record<string, string | undefined>;

const defaultDeps: DevSessionDeps = { isAlive: processAlive };

const sessionError = (code: DevSessionErrorCode, message: string, hint?: string): DevSessionError => ({
	code,
	message,
	...(hint === undefined ? {} : { hint }),
});

/** `<WARDEN_HOME>/dev`, the parent of every session directory. */
export function devSessionsDir(env: Env): string {
	return join(wardenHome(env), "dev");
}

/** `<WARDEN_HOME>/dev/<leaseId>/session.json` */
export function devSessionPath(env: Env, leaseId: string): string {
	return join(devSessionsDir(env), leaseId, "session.json");
}

function readRecord(path: string): DevSessionRecord | undefined {
	try {
		return parseDevSession(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return undefined;
	}
}

/** Writes the record atomically (temp file + rename) and returns its path. */
export function writeDevSession(env: Env, record: DevSessionRecord): Result<string, DevSessionError> {
	const path = devSessionPath(env, record.leaseId);
	try {
		mkdirSync(dirname(path), { recursive: true });
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
		renameSync(tmp, path);
		return ok(path);
	} catch (error) {
		return { success: false, error: sessionError("dev_session_io", `can't write ${path}: ${String(error)}`) };
	}
}

/** Deletes the record (the rest of the session directory stays: logs outlive the session). A missing record is fine. */
export function removeDevSession(env: Env, leaseId: string): void {
	try {
		rmSync(devSessionPath(env, leaseId), { force: true });
	} catch {
		// best-effort
	}
}

/** Live sessions the caller may use (`deps.visible`), newest first. Unreadable, invalid and dead-pid records are skipped. */
export function listDevSessions(
	env: Env,
	deps: DevSessionDeps = defaultDeps
): Result<DevSessionRecord[], DevSessionError> {
	const live = liveDevSessions(env, deps);
	return ok(deps.visible === undefined ? live : live.filter(deps.visible));
}

/** Every live session, whoever holds it. */
function liveDevSessions(env: Env, deps: DevSessionDeps): DevSessionRecord[] {
	let names: string[];
	try {
		names = readdirSync(devSessionsDir(env));
	} catch {
		return [];
	}
	const sessions: DevSessionRecord[] = [];
	for (const name of names) {
		const record = readRecord(devSessionPath(env, name));
		if (record !== undefined && deps.isAlive(record.pid)) sessions.push(record);
	}
	sessions.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
	return sessions;
}

/** Merges `patch` into the stored record (e.g. the broker adds `brokerSocket`). */
export function updateDevSession(
	env: Env,
	leaseId: string,
	patch: Partial<Omit<DevSessionRecord, "version" | "leaseId">>
): Result<DevSessionRecord, DevSessionError> {
	const current = readRecord(devSessionPath(env, leaseId));
	if (current === undefined)
		return { success: false, error: sessionError("no_dev_session", `no dev session ${leaseId}`) };
	const next: DevSessionRecord = { ...current, ...patch };
	const written = writeDevSession(env, next);
	return written.success ? ok(next) : written;
}

function describeSession(session: DevSessionRecord): string {
	const facts = `${session.platform}, :${session.port}, ${session.projectRoot}`;
	return session.host === undefined
		? `${session.deviceId} (${facts})`
		: `${session.deviceId} on ${session.host} (${facts}, lease ${session.leaseId})`;
}

/** Why a `--host` session serves no devtools call: it starts no broker, and `dev enable` refuses it. */
export function hostBrokerMissing(host: string): { message: string; hint: string } {
	return {
		message: `the \`dev --host\` session (${host}) has no devtools broker`,
		hint: "`warden dev logs` reads its Metro output; devtools need a `warden dev` session on this Mac",
	};
}

/**
 * For a caller whose own session may be the hidden one: `warden mcp` without Claude Code's hook keeps the id it was
 * started with, so after `/clear` it takes the new session's `warden dev` for another's.
 */
const OWN_SESSION_HINT =
	"If the running one is yours: `warden doctor` shows whether the Claude Code hook that names your session is missing (`warden install --claude` adds it); one started before /clear has to be restarted";

/**
 * The one live session matching `query` (`udid` = device id, `projectRoot` compared resolved). No match is
 * `no_dev_session`; more than one is `ambiguous_dev_session`, naming each so the caller can pass `--udid`; a named one
 * the caller may not use is `device_foreign`.
 */
export function findDevSession(
	env: Env,
	query: DevSessionQuery,
	deps: DevSessionDeps = defaultDeps
): Result<DevSessionRecord, DevSessionError> {
	const root = query.projectRoot === undefined ? undefined : resolve(query.projectRoot);
	const named = liveDevSessions(env, deps).filter(
		(s) =>
			(query.udid === undefined || s.deviceId === query.udid || s.leaseId === query.udid) &&
			(root === undefined || resolve(s.projectRoot) === root)
	);
	const matching = deps.visible === undefined ? named : named.filter(deps.visible);
	const byName = query.preferLocal || query.udid !== undefined;
	const local = byName ? matching.filter((s) => s.host === undefined) : [];
	const matches = local.length > 0 ? local : matching;
	const [first, ...rest] = matches;
	if (first === undefined && query.udid !== undefined && named.length > 0) {
		return {
			success: false,
			error: sessionError(
				"device_foreign",
				`the \`warden dev\` session on ${query.udid} belongs to another agent session`,
				`use a device this session claimed. ${OWN_SESSION_HINT}`
			),
		};
	}
	if (first === undefined) {
		return {
			success: false,
			error: sessionError(
				"no_dev_session",
				named.length > 0
					? "no running `warden dev` session of yours: the running one belongs to another agent session (after /clear, the one you left running does)"
					: "no running `warden dev` session matches",
				named.length > 0 ? OWN_SESSION_HINT : "start `warden dev`"
			),
		};
	}
	if (rest.length > 0) {
		return {
			success: false,
			error: sessionError(
				"ambiguous_dev_session",
				`${matches.length} running dev sessions: ${matches.map(describeSession).join("; ")}`,
				matches.some((s) => s.host !== undefined)
					? "pass --udid <device id>, or a `dev --host` session's lease id"
					: "pass --udid <id>"
			),
		};
	}
	return ok(first);
}
