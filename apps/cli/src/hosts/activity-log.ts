import {
	appendFileSync,
	closeSync,
	fstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { wardenHome } from "@delacour/warden-core/store";
import { redactArgv } from "./allowlist";

/**
 * What `warden host logs` reads beside the lease events: `$WARDEN_HOME/logs/host-activity.jsonl`, one JSON line per
 * command another machine ran or was refused here (`__host-serve`, whichever way it came in, and the uplink's own
 * refusals) and per status line of the uplink. Writing is best effort: it never fails the command it records.
 */

type Env = Record<string, string | undefined>;

export type CommandEntry = {
	kind: "command";
	at: number;
	/** left out when the caller is unknown (a key that is not granted) */
	machineId?: string;
	user?: string;
	org?: string;
	/** without secret values ({@link redactArgv}), cut at {@link MAX_ARGV_CHARS} */
	argv: string[];
	/** why it did not run */
	refused?: string;
};

export type UplinkEntry = { kind: "uplink"; at: number; text: string };

export type ActivityEntry = CommandEntry | UplinkEntry;

/** The file is moved to `.1` (replacing the last one) past this size: 10 MB on disk at most. */
const MAX_BYTES = 5_000_000;
const MAX_ARGV_CHARS = 2_000;
const MAX_REASON_CHARS = 1_000;
/** a rotation takes milliseconds: an older lock was left by a process that died */
const STALE_LOCK_MS = 10_000;

export function activityLogPath(env: Env): string {
	return join(wardenHome(env), "logs", "host-activity.jsonl");
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

function capArgv(argv: readonly string[]): string[] {
	const out: string[] = [];
	let left = MAX_ARGV_CHARS;
	for (const word of argv) {
		if (left <= 0) return [...out, "…"];
		out.push(cut(word, left));
		left -= word.length + 1;
	}
	return out;
}

/** The entry for one command `owner` asked for; `refused` = why it did not run. */
export function servedCommand(
	at: number,
	owner: { machineId: string; user: string; org?: string } | undefined,
	argv: readonly string[],
	refused?: string
): CommandEntry {
	return {
		kind: "command",
		at,
		...(owner ? { machineId: owner.machineId, user: owner.user } : {}),
		...(owner?.org !== undefined ? { org: owner.org } : {}),
		argv: capArgv(redactArgv(argv)),
		...(refused !== undefined ? { refused: cut(refused, MAX_REASON_CHARS) } : {}),
	};
}

function sizeOf(path: string): number {
	return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

/** Take the lock file, or undefined while another process holds it; one that is stale at `now` is cleared for the next writer. */
function takeLock(path: string, now: number): number | undefined {
	try {
		return openSync(path, "wx", 0o600);
	} catch {
		const held = statSync(path, { throwIfNoEntry: false });
		if (held && now - held.mtimeMs > STALE_LOCK_MS) rmSync(path, { force: true });
		return undefined;
	}
}

/** Every served command is its own process: the lock keeps a second one from moving the fresh file over the full one. */
function rotate(path: string, maxBytes: number, now: number): void {
	if (sizeOf(path) < maxBytes) return;
	const lock = takeLock(`${path}.lock`, now);
	if (lock === undefined) return;
	try {
		if (sizeOf(path) >= maxBytes) renameSync(path, `${path}.1`);
	} finally {
		closeSync(lock);
		rmSync(`${path}.lock`, { force: true });
	}
}

/** Add `entry`, written now: its `at` is the clock the rotation goes by. */
export function appendActivity(env: Env, entry: ActivityEntry, maxBytes = MAX_BYTES): void {
	const path = activityLogPath(env);
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		rotate(path, maxBytes, entry.at);
		appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	} catch {}
}

const optionalText = (value: unknown) => value === undefined || typeof value === "string";

function isEntry(value: unknown): value is ActivityEntry {
	if (typeof value !== "object" || value === null) return false;
	const get = (key: string): unknown => Reflect.get(value, key);
	if (typeof get("at") !== "number") return false;
	if (get("kind") === "uplink") return typeof get("text") === "string";
	if (get("kind") !== "command") return false;
	const argv = get("argv");
	return (
		Array.isArray(argv) &&
		argv.every((word) => typeof word === "string") &&
		["machineId", "user", "org", "refused"].every((key) => optionalText(get(key)))
	);
}

function parseLine(line: string): ActivityEntry[] {
	try {
		const value: unknown = JSON.parse(line);
		return isEntry(value) ? [value] : [];
	} catch {
		return [];
	}
}

/** Where the last read stopped: the file (a rotation renames it, its inode stays) and the bytes taken from it. */
export type ActivityCursor = { ino: number; offset: number };

type OpenFile = { fd: number; ino: number; size: number };

function open(path: string): OpenFile | undefined {
	try {
		const fd = openSync(path, "r");
		const { ino, size } = fstatSync(fd);
		return { fd, ino, size };
	} catch {
		return undefined;
	}
}

const NEWLINE = 10;

/** The whole lines of `file` from `offset`, and the offset after the last of them. */
function readFrom(file: OpenFile, offset: number): { entries: ActivityEntry[]; offset: number } {
	const buf = Buffer.alloc(Math.max(0, file.size - offset));
	const got = buf.subarray(0, readSync(file.fd, buf, 0, buf.length, offset));
	const end = got.lastIndexOf(NEWLINE) + 1;
	return { entries: got.toString("utf8", 0, end).split("\n").flatMap(parseLine), offset: offset + end };
}

/** Every kept entry, oldest first; with the `cursor` of an earlier read, only those written since. */
export function readActivity(
	env: Env,
	cursor?: ActivityCursor
): { entries: ActivityEntry[]; cursor: ActivityCursor | undefined } {
	const path = activityLogPath(env);
	// the current file first: a rotation between the two opens then shows the same file twice, never skips one
	const current = open(path);
	const rotated = open(`${path}.1`);
	const files = [rotated, current].filter((f) => f !== undefined);
	try {
		const distinct = files.filter((f, i) => files.findIndex((other) => other.ino === f.ino) === i);
		const from = distinct.findIndex((f) => f.ino === cursor?.ino);
		const entries: ActivityEntry[] = [];
		let next = cursor;
		for (const file of distinct.slice(Math.max(0, from))) {
			const start = file.ino === cursor?.ino && cursor.offset <= file.size ? cursor.offset : 0;
			const read = readFrom(file, start);
			for (const entry of read.entries) entries.push(entry);
			next = { ino: file.ino, offset: read.offset };
		}
		return { entries, cursor: next };
	} finally {
		for (const file of files) closeSync(file.fd);
	}
}
