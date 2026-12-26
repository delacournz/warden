import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmdirSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { wardenHome } from "@delacour/warden-core/store";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { lookupHost, parseJsonOutput, remoteFailure, wardenArgv, wardenJson } from "./remote";
import { safeUnpack } from "./safe-unpack";
import { spawnUpload, type UploadFile } from "./setup";
import { sshArgv } from "./ssh";

/**
 * App builds sent to a host, content-addressed: `$WARDEN_HOME/uploads/<hash>/<name>` on the host, where `hash` is
 * {@link treeHash} of the build. The laptop asks first (`__host-recv --check`), so a build is sent once per host.
 */

const HASH = /^[0-9a-f]{64}$/;
const NAME = /^[A-Za-z0-9_][A-Za-z0-9._ +-]*$/;

export const isUploadHash = (s: string): boolean => HASH.test(s);
export const isUploadName = (s: string): boolean => NAME.test(s) && s !== "." && s !== "..";

/** a file name's limit; a folded name can be longer than its original (one ligature becomes several letters) */
const NAME_MAX = 255;

/**
 * The name a build goes to a host under: its own when the host takes it, else accents folded to ASCII and every other
 * character `_`, extension kept (the installer goes by it). Hosts keep their rule, so older ones take it too; the
 * upload's directory is its content hash, so two names that fold together never overwrite each other.
 */
export function safeUploadName(name: string): string {
	if (isUploadName(name) && name.length <= NAME_MAX) return name;
	const fold = (s: string): string =>
		s
			.normalize("NFKD")
			.replace(/\p{M}/gu, "")
			.replace(/[^A-Za-z0-9._ +-]/gu, "_");
	const dot = name.lastIndexOf(".");
	const ext = dot < 0 ? "" : fold(name.slice(dot)).slice(0, 16);
	const folded = fold(dot < 0 ? name : name.slice(0, dot));
	const stem = /[A-Za-z0-9]/.test(folded) ? folded : "app";
	return `${/^[A-Za-z0-9_]/.test(stem) ? "" : "_"}${stem}`.slice(0, NAME_MAX - ext.length) + ext;
}

/**
 * Caps on one received build. 4 GiB is several times the largest debug simulator build or APK we have seen
 * (hundreds of MB) and still a bounded share of a runner's disk; 100,000 files is over ten times a large app
 * bundle's asset count. Archive bytes are counted as they stream (only an uncompressed tar is taken, so they
 * bound what is written).
 */
export const UPLOAD_MAX_BYTES = 4 * 1024 ** 3;
export const UPLOAD_MAX_ENTRIES = 100_000;

export type UploadLimits = { maxBytes: number; maxEntries: number };

const UPLOAD_LIMITS: UploadLimits = { maxBytes: UPLOAD_MAX_BYTES, maxEntries: UPLOAD_MAX_ENTRIES };

async function hashFile(hash: ReturnType<typeof createHash>, path: string): Promise<void> {
	for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
}

/**
 * SHA-256 over a file or a tree: each entry's relative path, kind, exec bit and content (or link target), in order.
 * File contents are streamed into the hash, never read whole.
 */
export async function treeHash(path: string): Promise<string> {
	const hash = createHash("sha256");
	const walk = async (abs: string, rel: string): Promise<void> => {
		const st = lstatSync(abs);
		if (st.isSymbolicLink()) {
			hash.update(`L ${rel} ${readlinkSync(abs)}\n`);
		} else if (st.isDirectory()) {
			hash.update(`D ${rel}\n`);
			for (const name of readdirSync(abs).sort()) await walk(join(abs, name), rel === "" ? name : `${rel}/${name}`);
		} else {
			hash.update(`F ${rel} ${st.mode & 0o111 ? "x" : "-"} ${st.size}\n`);
			await hashFile(hash, abs);
		}
	};
	await walk(path, "");
	return hash.digest("hex");
}

/** The first entry under `path` a host refuses, and why: a symlink, a device or socket, a file with hard links. */
function firstUnsendable(path: string, rel = basename(path)): string | undefined {
	const st = lstatSync(path);
	if (st.isDirectory()) {
		for (const name of readdirSync(path).sort()) {
			const bad = firstUnsendable(join(path, name), `${rel}/${name}`);
			if (bad !== undefined) return bad;
		}
		return undefined;
	}
	if (!st.isFile()) return `${rel}: a symlink or special file`;
	return st.nlink > 1 ? `${rel}: a file with a hard link` : undefined;
}

/**
 * `tar` of `path` into `dir` with `name` (default: its own) at the top; returns the archive path. A different name is a
 * link to `path` that tar follows (`-h`, in bsdtar and GNU tar alike; a build holds no links of its own).
 */
export async function packTree(path: string, dir: string, name = basename(path)): Promise<string> {
	const out = join(dir, `${randomUUID()}.tar`);
	if (name === basename(path)) {
		await tar(["-c", "-f", out, "-C", dirname(path), name], path);
		return out;
	}
	const staging = mkdtempSync(join(dir, ".name-"));
	const link = join(staging, name);
	try {
		symlinkSync(resolve(path), link);
		await tar(["-c", "-h", "-f", out, "-C", staging, name], path);
		return out;
	} finally {
		rmSync(link, { force: true });
		rmdirSync(staging);
	}
}

async function tar(args: string[], path: string): Promise<void> {
	const proc = Bun.spawn(["tar", ...args], {
		stdout: "ignore",
		stderr: "pipe",
		// macOS tar would add `._<name>` entries for extended attributes; a build needs none
		env: { ...process.env, COPYFILE_DISABLE: "1" },
	});
	const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`tar ${path}: ${stderr.trim()}`);
}

const uploadPath = (home: string, hash: string, name: string) => join(home, "uploads", hash, name);

/** On the host: whether `hash` is already here, and where it is (or will be). */
export function checkUpload(home: string, hash: string, name: string): { present: boolean; path: string } {
	const path = uploadPath(home, hash, name);
	const present = existsSync(path);
	// a build asked for again is in use: its age restarts, so the prune keeps it
	if (present) touch(dirname(path));
	return { present, path };
}

/** uploads nobody asked for in this long are removed when the next one arrives */
export const UPLOAD_KEEP_MS = 7 * 86_400_000;

function touch(path: string): void {
	try {
		const now = new Date();
		utimesSync(path, now, now);
	} catch {
		// best effort: an untouched upload is only pruned sooner
	}
}

/** a scratch dir (`.unpack-*`, `.recv-*`) this old belongs to a receive that died */
export const UPLOAD_SCRATCH_KEEP_MS = 3_600_000;

/** Remove uploads not used within `keepMs` and scratch dirs older than an hour, except `keep`. Returns the names removed. */
export function pruneUploads(home: string, now: number, keepMs = UPLOAD_KEEP_MS, keep?: string): string[] {
	const root = join(home, "uploads");
	if (!existsSync(root)) return [];
	const removed: string[] = [];
	for (const entry of readdirSync(root)) {
		if (entry === keep || entry === LEDGER) continue;
		const path = join(root, entry);
		try {
			const keepFor = entry.startsWith(".") ? Math.min(keepMs, UPLOAD_SCRATCH_KEEP_MS) : keepMs;
			if (now - statSync(path).mtimeMs <= keepFor) continue;
			removeUpload(home, entry);
			removed.push(entry);
		} catch {
			// gone meanwhile, or not ours to read: leave it
		}
	}
	return removed;
}

/**
 * How much one caller's uploads, and everybody's, may hold on a host. A caller keeps four full-size builds
 * ({@link UPLOAD_MAX_BYTES}; dozens of real ones) and the host sixteen, so looping `__host-recv` with new content
 * cannot fill its disk.
 */
export const UPLOAD_OWNER_BYTES = 4 * UPLOAD_MAX_BYTES;
export const UPLOAD_TOTAL_BYTES = 16 * UPLOAD_MAX_BYTES;

export type UploadBudget = { ownerBytes: number; totalBytes: number };

const UPLOAD_BUDGET: UploadBudget = { ownerBytes: UPLOAD_OWNER_BYTES, totalBytes: UPLOAD_TOTAL_BYTES };

/** an upload asked for within this long may be about to be installed, so making room never removes it */
export const UPLOAD_IN_USE_MS = 3_600_000;

/** `uploads/.ledger/<hash>.json`: who sent an upload and its size, so the budgets need no walk of every build */
const LEDGER = ".ledger";

const ledgerPath = (home: string, hash: string) => join(home, "uploads", LEDGER, `${hash}.json`);

function removeUpload(home: string, entry: string): void {
	rmSync(join(home, "uploads", entry), { recursive: true, force: true });
	rmSync(ledgerPath(home, entry), { force: true });
}

function treeBytes(path: string): number {
	const st = lstatSync(path);
	if (!st.isDirectory()) return st.size;
	return readdirSync(path).reduce((sum, name) => sum + treeBytes(join(path, name)), 0);
}

type Held = { hash: string; owner: string | undefined; bytes: number; usedMs: number };

function ledgerEntry(home: string, hash: string): { owner: string; bytes: number } | undefined {
	try {
		const json: unknown = JSON.parse(readFileSync(ledgerPath(home, hash), "utf8"));
		const owner: unknown = typeof json === "object" && json !== null ? Reflect.get(json, "owner") : undefined;
		const bytes: unknown = typeof json === "object" && json !== null ? Reflect.get(json, "bytes") : undefined;
		return typeof owner === "string" && typeof bytes === "number" ? { owner, bytes } : undefined;
	} catch {
		return undefined;
	}
}

/** Every upload on the host, least recently used first. One with no ledger entry has no owner and its size on disk. */
function heldUploads(home: string): Held[] {
	const root = join(home, "uploads");
	if (!existsSync(root)) return [];
	const held: Held[] = [];
	for (const hash of readdirSync(root)) {
		if (hash.startsWith(".")) continue;
		try {
			const usedMs = statSync(join(root, hash)).mtimeMs;
			const entry = ledgerEntry(home, hash);
			held.push({ hash, owner: entry?.owner, bytes: entry?.bytes ?? treeBytes(join(root, hash)), usedMs });
		} catch {
			// gone meanwhile
		}
	}
	return held.sort((a, b) => a.usedMs - b.usedMs);
}

const sumBytes = (held: readonly Held[]): number => held.reduce((sum, h) => sum + h.bytes, 0);

/**
 * Make sure both budgets have room for one more upload of `want` bytes from `owner`. While one has less, the least
 * recently used upload it counts (the caller's own for theirs, anyone's for the host's) is removed, unless it was
 * used within {@link UPLOAD_IN_USE_MS}. A budget still short after that is the error.
 */
function makeRoom(home: string, owner: string, want: number, budget: UploadBudget, now: number): Result<void> {
	let held = heldUploads(home);
	const scopes = [
		{ limit: budget.ownerBytes, counts: (h: Held) => h.owner === owner, what: "this caller's uploads on the host" },
		{ limit: budget.totalBytes, counts: () => true, what: "the host's uploads" },
	];
	for (const { limit, counts, what } of scopes) {
		const free = (): number => limit - sumBytes(held.filter(counts));
		while (free() < want) {
			const oldest = held.find((h) => counts(h) && now - h.usedMs > UPLOAD_IN_USE_MS);
			if (oldest === undefined) {
				return err(`${what} are at their limit (${limit} bytes): one unused for an hour makes room for the next`);
			}
			removeUpload(home, oldest.hash);
			held = held.filter((h) => h !== oldest);
		}
	}
	return ok(undefined);
}

function recordUpload(home: string, hash: string, owner: string): void {
	if (existsSync(ledgerPath(home, hash))) return;
	try {
		mkdirSync(dirname(ledgerPath(home, hash)), { recursive: true });
		writeFileSync(ledgerPath(home, hash), JSON.stringify({ owner, bytes: treeBytes(join(home, "uploads", hash)) }));
	} catch {
		// best effort: an unrecorded upload still counts for the host's budget, by its size on disk
	}
}

export type ReceiveOptions = {
	/** who is sending: the budget's key (`WARDEN_HOST_OWNER` on a served host; `""` when nobody is named) */
	owner?: string;
	budget?: UploadBudget;
	now?: number;
};

/**
 * On the host: unpack the tar on `input` through {@link safeUnpack} (plain files and directories under `name`
 * only, within `limits`, once {@link makeRoom} found room for it) into a fresh scratch dir, check its tree hash, then
 * move it to `uploads/<hash>/` in one rename. A refusal or a mismatch (a truncated or altered stream) leaves nothing
 * behind.
 */
export async function receiveUpload(
	home: string,
	target: { hash: string; name: string },
	input: ReadableStream<Uint8Array>,
	limits: UploadLimits = UPLOAD_LIMITS,
	options: ReceiveOptions = {}
): Promise<Result<string>> {
	const { hash, name } = target;
	if (!isUploadHash(hash) || !isUploadName(name)) return err(`bad upload ${hash}/${name}`);
	const { owner = "", budget = UPLOAD_BUDGET, now = Date.now() } = options;
	const room = makeRoom(home, owner, limits.maxBytes, budget, now);
	if (!room.success) return room;
	const got = await safeUnpack(input, {
		scratchDir: join(home, "uploads"),
		final: uploadPath(home, hash, name),
		expectName: name,
		...limits,
		verify: async (path) => {
			const actual = await treeHash(path);
			return actual === hash
				? ok(undefined)
				: err(`the upload's content (${actual.slice(0, 12)}) does not match ${hash.slice(0, 12)}`);
		},
	});
	if (got.success) {
		recordUpload(home, hash, owner);
		pruneUploads(home, now, UPLOAD_KEEP_MS, hash);
	}
	return got;
}

export type UploadDeps = { upload?: UploadFile };

function stringField(json: unknown, key: string): string | undefined {
	const v: unknown = typeof json === "object" && json !== null ? Reflect.get(json, key) : undefined;
	return typeof v === "string" ? v : undefined;
}

/** Send the build at `path` to `hostName` unless it has it already; the path of the copy on the host. */
export async function uploadToHost(
	ctx: CommandContext,
	hostName: string,
	path: string,
	deps: UploadDeps = {}
): Promise<Result<string>> {
	const host = lookupHost(ctx, hostName);
	if (!host.success) return host;
	const name = basename(path);
	const unsendable = firstUnsendable(path);
	if (unsendable !== undefined) {
		return err(`${unsendable}; a host takes plain files and directories only`);
	}
	const hash = await treeHash(path);
	const sendAs = safeUploadName(name);
	const args = ["__host-recv", "--hash", hash, "--name", sendAs, "--json"];
	const checked = await wardenJson(ctx, host.data, [...args.slice(0, -1), "--check", "--json"]);
	if (!checked.success) return checked;
	const present: unknown =
		typeof checked.data.json === "object" && checked.data.json !== null
			? Reflect.get(checked.data.json, "present")
			: false;
	const there = stringField(checked.data.json, "path");
	if (present === true && there !== undefined) return ok(there);
	const scratch = join(wardenHome(ctx.env), "uploads-out");
	mkdirSync(scratch, { recursive: true });
	const archive = await packTree(path, scratch, sendAs);
	try {
		const argv = sshArgv(host.data, wardenArgv(host.data, args), { home: wardenHome(ctx.env) });
		const sent = await (deps.upload ?? spawnUpload)(argv, archive);
		const json = parseJsonOutput(sent.stdout);
		const at = stringField(json, "path");
		if (sent.exitCode === 0 && at !== undefined) return ok(at);
		const why = remoteFailure(json)?.message ?? (sent.stderr.trim() || `exited ${sent.exitCode}`);
		return err(`${hostName}: upload of ${name} failed: ${why}`);
	} finally {
		rmSync(archive, { force: true });
	}
}
