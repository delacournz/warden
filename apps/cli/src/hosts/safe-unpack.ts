import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { err, ok, type Result } from "@delacour/warden-types/result";

/**
 * Unpack a tar from someone else (a laptop's upload, a host's evidence) without trusting it. Every header is read
 * as it streams past, before `tar` sees it, and the archive is refused at the first entry that is not a plain file
 * or directory under `expectName`, or once it passes a cap. What `tar` wrote is walked again with `lstat`, then
 * `verify` runs on it, and only then is it moved to `final` in one rename. A refusal at any step removes the
 * scratch dir, so nothing is left behind.
 */

export type SafeUnpackOptions = {
	/** the parent of the fresh scratch dir (`.unpack-<uuid>`); on the same filesystem as `final` */
	scratchDir: string;
	/** where the single top-level entry ends up; one already there is kept (content-addressed callers) unless `replace` */
	final: string;
	/** an entry already at `final` is removed once the new one passed every check, then replaced */
	replace?: boolean;
	/** the one top-level name the archive may hold */
	expectName: string;
	/** archive bytes read from the stream, at most (headers and padding included) */
	maxBytes: number;
	/** files and directories, at most */
	maxEntries: number;
	/** checked on the unpacked entry before it is moved (a content hash); an error refuses the archive */
	verify?: (path: string) => Promise<Result<void>>;
};

const BLOCK = 512;
/** a pax or GNU long-name record is a few hundred bytes; more is not a build */
const MAX_META_BYTES = 64 * 1024;

class Refused extends Error {}

function cString(bytes: Uint8Array): string {
	const end = bytes.indexOf(0);
	return new TextDecoder().decode(end >= 0 ? bytes.subarray(0, end) : bytes);
}

/** A tar numeric field: octal text, or base-256 when the top bit of its first byte is set. */
function numeric(bytes: Uint8Array): number {
	const first = bytes[0] ?? 0;
	if (first & 0x80) {
		let n = first & 0x7f;
		for (const b of bytes.subarray(1)) n = n * 256 + b;
		return n;
	}
	const text = cString(bytes).trim();
	if (text === "") return 0;
	if (!/^[0-7]+$/.test(text)) throw new Refused("not a tar archive (bad number field)");
	return Number.parseInt(text, 8);
}

function checksumOk(block: Uint8Array): boolean {
	let sum = 0;
	for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (block[i] ?? 0);
	return sum === numeric(block.subarray(148, 156));
}

/**
 * Records are `<len> <key>=<value>\n`, where `len` counts bytes, so they are split on the bytes: a value may be
 * multi-byte UTF-8, or raw bytes (macOS libarchive writes `SCHILY.xattr.*` values so). Only a key and its value are
 * decoded, so a value's encoding can never move where the next record starts.
 */
function paxRecords(data: Uint8Array): Map<string, string> {
	const out = new Map<string, string>();
	const decoder = new TextDecoder();
	let at = 0;
	while (at < data.length) {
		const space = data.indexOf(0x20, at);
		if (space < 0) break;
		const digits = decoder.decode(data.subarray(at, space));
		const len = /^\d+$/.test(digits) ? Number.parseInt(digits, 10) : Number.NaN;
		const end = at + len;
		if (!Number.isFinite(len) || end <= space + 1 || end > data.length || data[end - 1] !== 0x0a) {
			throw new Refused("not a tar archive (bad pax record)");
		}
		const record = data.subarray(space + 1, end - 1);
		const eq = record.indexOf(0x3d);
		if (eq > 0) out.set(decoder.decode(record.subarray(0, eq)), decoder.decode(record.subarray(eq + 1)));
		at = end;
	}
	return out;
}

/** Plain files (`0`, NUL, `7`) and directories (`5`) only. */
function refuseType(type: string): void {
	if (type === "1" || type === "2" || type === "K") throw new Refused("a link in the archive");
	if (type !== "0" && type !== "\0" && type !== "7" && type !== "5") {
		throw new Refused(`a special file in the archive (type ${JSON.stringify(type)})`);
	}
}

/** Why `name` may not be unpacked, if it may not: absolute, `..`, or outside `expectName`. */
function nameRefusal(name: string, expectName: string): string | undefined {
	if (name.startsWith("/")) return `absolute path in the archive: ${name}`;
	const segments = name.split("/").filter((s) => s !== "" && s !== ".");
	if (segments.includes("..")) return `a .. path in the archive: ${name}`;
	const [top] = segments;
	if (top === undefined) return "an entry with no name";
	// macOS tar may carry a file's extended attributes as `._<name>` beside it
	if (top !== expectName && top !== `._${expectName}`) return `the archive holds ${top}, not ${expectName}`;
	return undefined;
}

/**
 * Whether the header's prefix field is part of its name: yes for `ustar\0`, no for GNU tar's `ustar  \0`. Any other
 * magic is refused, since bsdtar reads the prefix of every `ustar…` that is not GNU's and GNU tar of `ustar\0` only.
 */
function usesPrefix(block: Uint8Array): boolean | undefined {
	const magic = String.fromCharCode(...block.subarray(257, 265));
	if (magic.startsWith("ustar\0")) return true;
	if (magic === "ustar  \0") return false;
	return undefined;
}

type Phase =
	| { kind: "header" }
	| { kind: "data"; left: number }
	| { kind: "meta"; left: number; pad: number; chunks: Uint8Array[]; meta: "pax" | "longname" }
	| { kind: "end" };

/**
 * Reads tar headers as bytes stream past (ustar, pax and GNU long names) and throws {@link Refused} at the first
 * thing `safeUnpack` does not take. Never buffers more than one header block or one metadata record.
 */
export class TarInspector {
	private bytes = 0;
	private entries = 0;
	private phase: Phase = { kind: "header" };
	private pending = new Uint8Array(0);
	private nextName: string | undefined;
	private nextSize: number | undefined;
	private sawHeader = false;

	constructor(private readonly opts: Pick<SafeUnpackOptions, "expectName" | "maxBytes" | "maxEntries">) {}

	get finished(): boolean {
		return this.phase.kind === "end";
	}

	/** why the stream may not end here */
	get endedEarly(): string {
		return this.sawHeader ? "the archive ends early" : "not a tar archive (too short)";
	}

	push(chunk: Uint8Array): void {
		this.bytes += chunk.length;
		if (this.bytes > this.opts.maxBytes) throw new Refused(`the archive is over ${this.opts.maxBytes} bytes`);
		let at = 0;
		while (at < chunk.length && this.phase.kind !== "end") {
			const phase = this.phase;
			if (phase.kind === "data") at = this.skipData(phase, chunk, at);
			else if (phase.kind === "meta") at = this.readMeta(phase, chunk, at);
			else at = this.readHeader(chunk, at);
		}
	}

	private skipData(phase: Extract<Phase, { kind: "data" }>, chunk: Uint8Array, at: number): number {
		const take = Math.min(phase.left, chunk.length - at);
		phase.left -= take;
		if (phase.left === 0) this.phase = { kind: "header" };
		return at + take;
	}

	private readMeta(phase: Extract<Phase, { kind: "meta" }>, chunk: Uint8Array, at: number): number {
		const take = Math.min(phase.left + phase.pad, chunk.length - at);
		const dataTake = Math.min(phase.left, take);
		if (dataTake > 0) phase.chunks.push(chunk.slice(at, at + dataTake));
		phase.left -= dataTake;
		phase.pad -= take - dataTake;
		if (phase.left === 0 && phase.pad === 0) {
			this.phase = { kind: "header" };
			this.endMeta(phase);
		}
		return at + take;
	}

	private readHeader(chunk: Uint8Array, at: number): number {
		const take = Math.min(BLOCK - this.pending.length, chunk.length - at);
		const merged = new Uint8Array(this.pending.length + take);
		merged.set(this.pending, 0);
		merged.set(chunk.subarray(at, at + take), this.pending.length);
		this.pending = merged;
		if (this.pending.length === BLOCK) {
			this.pending = new Uint8Array(0);
			this.header(merged);
		}
		return at + take;
	}

	private endMeta(phase: Extract<Phase, { kind: "meta" }>): void {
		const data = new Uint8Array(phase.chunks.reduce((n, c) => n + c.length, 0));
		let at = 0;
		for (const c of phase.chunks) {
			data.set(c, at);
			at += c.length;
		}
		if (phase.meta === "longname") {
			this.nextName = this.checkedName(cString(data));
			return;
		}
		const records = paxRecords(data);
		for (const key of records.keys()) {
			if (key === "linkpath") throw new Refused("a link in the archive");
			if (key.startsWith("GNU.sparse")) throw new Refused("a sparse file in the archive");
		}
		const path = records.get("path");
		if (path !== undefined) this.nextName = this.checkedName(path);
		const size = records.get("size");
		if (size !== undefined) {
			if (!/^\d+$/.test(size)) throw new Refused("not a tar archive (bad pax size)");
			this.nextSize = Number.parseInt(size, 10);
		}
	}

	/** Every name the archive offers is checked, even one a later record replaces: tar may read them otherwise. */
	private checkedName(name: string): string {
		const why = nameRefusal(name, this.opts.expectName);
		if (why !== undefined) throw new Refused(why);
		return name;
	}

	private startMeta(meta: "pax" | "longname", size: number): void {
		if (size > MAX_META_BYTES) throw new Refused("a tar metadata record that is too large");
		const pad = (BLOCK - (size % BLOCK)) % BLOCK;
		this.phase = size === 0 ? { kind: "header" } : { kind: "meta", left: size, pad, chunks: [], meta };
	}

	private header(block: Uint8Array): void {
		if (block.every((b) => b === 0)) {
			if (!this.sawHeader) throw new Refused("not a tar archive (empty)");
			this.phase = { kind: "end" };
			return;
		}
		if (usesPrefix(block) === undefined || !checksumOk(block)) {
			throw new Refused("not a tar archive (only an uncompressed tar is taken)");
		}
		this.sawHeader = true;
		const type = String.fromCharCode(block[156] ?? 0);
		const size = numeric(block.subarray(124, 136));
		if (type === "x" || type === "L") {
			this.startMeta(type === "x" ? "pax" : "longname", size);
			return;
		}
		refuseType(type);
		this.entry(block, type, size);
	}

	/** A file or directory header: its name checked and counted, its data skipped. */
	private entry(block: Uint8Array, type: string, size: number): void {
		const ustarName = cString(block.subarray(0, 100));
		const prefix = usesPrefix(block) ? cString(block.subarray(345, 500)) : "";
		// a long name or pax path that replaces the header's own was checked when it was read
		if (this.nextName === undefined) this.checkedName(prefix !== "" ? `${prefix}/${ustarName}` : ustarName);
		const dataSize = this.nextSize ?? size;
		// bsdtar takes such a file for a directory and reads its data as the next headers, which were never checked here
		if (type !== "5" && (ustarName.endsWith("/") || this.nextName?.endsWith("/"))) {
			throw new Refused("a file in the archive whose name ends in a slash");
		}
		this.nextName = undefined;
		this.nextSize = undefined;
		if (type === "5" && dataSize !== 0) throw new Refused("a directory entry that carries data");
		this.entries += 1;
		if (this.entries > this.opts.maxEntries) throw new Refused(`the archive has over ${this.opts.maxEntries} entries`);
		const padded = Math.ceil(dataSize / BLOCK) * BLOCK;
		this.phase = padded > 0 ? { kind: "data", left: padded } : { kind: "header" };
	}
}

/** The first entry under `path` that is not a plain file (with one link) or a directory; counts into `seen`. */
function badEntry(path: string, seen: { count: number }, maxEntries: number): string | undefined {
	const st = lstatSync(path);
	seen.count += 1;
	if (seen.count > maxEntries) return `the archive has over ${maxEntries} entries`;
	if (st.isFile()) return st.nlink > 1 ? "a link in the archive" : undefined;
	if (!st.isDirectory()) return "a link or special file in the archive";
	for (const name of readdirSync(path)) {
		const why = badEntry(join(path, name), seen, maxEntries);
		if (why !== undefined) return why;
	}
	return undefined;
}

/** Walk what tar wrote with `lstat`: plain files (one link each) and directories only, and count them. */
function walkRefusal(scratch: string, expectName: string, maxEntries: number): string | undefined {
	const top = readdirSync(scratch).filter((n) => n !== `._${expectName}`);
	if (top.length !== 1 || top[0] !== expectName) {
		return `the archive holds ${top.join(", ") || "nothing"}, not ${expectName}`;
	}
	return badEntry(join(scratch, expectName), { count: 0 }, maxEntries);
}

/** Feed `input` to `tar -x` in `scratch`, every byte through `inspector` first. */
async function extract(
	input: ReadableStream<Uint8Array>,
	scratch: string,
	inspector: TarInspector
): Promise<Result<void>> {
	const proc = Bun.spawn(["tar", "-x", "-f", "-", "-C", scratch, "--no-same-owner"], {
		stdin: "pipe",
		stdout: "ignore",
		stderr: "pipe",
	});
	const stderr = new Response(proc.stderr).text();
	const reader = input.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			inspector.push(value);
			proc.stdin.write(value);
			await proc.stdin.flush();
			if (inspector.finished) break;
		}
		if (!inspector.finished) throw new Refused(inspector.endedEarly);
		await proc.stdin.end();
	} catch (error) {
		proc.kill();
		await proc.exited;
		void reader.cancel().catch(() => undefined);
		return err(
			error instanceof Refused ? error.message : `tar: ${error instanceof Error ? error.message : String(error)}`
		);
	}
	void reader.cancel().catch(() => undefined);
	const code = await proc.exited;
	if (code !== 0) return err(`tar: ${(await stderr).trim() || `exited ${code}`}`);
	return ok(undefined);
}

/** Unpack the tar on `input` to `opts.final` (see the module comment); the final path, or why it was refused. */
export async function safeUnpack(input: ReadableStream<Uint8Array>, opts: SafeUnpackOptions): Promise<Result<string>> {
	mkdirSync(opts.scratchDir, { recursive: true });
	const scratch = join(opts.scratchDir, `.unpack-${randomUUID()}`);
	mkdirSync(scratch, { mode: 0o700 });
	try {
		const extracted = await extract(input, scratch, new TarInspector(opts));
		if (!extracted.success) return extracted;
		const why = walkRefusal(scratch, opts.expectName, opts.maxEntries);
		if (why !== undefined) return err(why);
		const got = join(scratch, opts.expectName);
		if (opts.verify !== undefined) {
			const verified = await opts.verify(got);
			if (!verified.success) return verified;
		}
		if (existsSync(opts.final)) {
			if (opts.replace !== true) return ok(opts.final);
			rmSync(opts.final, { recursive: true, force: true });
		}
		mkdirSync(dirname(opts.final), { recursive: true });
		renameSync(got, opts.final);
		return ok(opts.final);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
