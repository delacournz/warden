/** Hand-built ustar archives for tests: any entry type and name, which a real `tar -c` would refuse to write. */

export type TarEntry =
	/** `magic`: the 8 bytes at the magic field, in place of `ustar\0` + `00`; `prefix`: the ustar prefix field */
	| { type: "file"; name: string; body?: string; mode?: number; magic?: string; prefix?: string }
	| { type: "dir"; name: string; body?: string }
	| { type: "symlink"; name: string; target: string }
	| { type: "hardlink"; name: string; target: string }
	| { type: "fifo"; name: string }
	/** a value given as bytes is written raw, as macOS libarchive writes `SCHILY.xattr.*` values */
	| { type: "pax"; records: Record<string, string | Uint8Array> }
	| { type: "longname"; name: string };

const BLOCK = 512;

function field(block: Uint8Array, at: number, len: number, value: string): void {
	block.set(new TextEncoder().encode(value).subarray(0, len), at);
}

function octal(value: number, len: number): string {
	return `${value.toString(8).padStart(len - 1, "0")}\0`;
}

function header(
	name: string,
	typeflag: string,
	size: number,
	mode: number,
	link = "",
	{ magic = "ustar\x0000", prefix = "" }: { magic?: string; prefix?: string } = {}
): Uint8Array {
	const block = new Uint8Array(BLOCK);
	field(block, 0, 100, name);
	field(block, 100, 8, octal(mode, 8));
	field(block, 108, 8, octal(0, 8));
	field(block, 116, 8, octal(0, 8));
	field(block, 124, 12, octal(size, 12));
	field(block, 136, 12, octal(0, 12));
	field(block, 148, 8, "        ");
	field(block, 156, 1, typeflag);
	field(block, 157, 100, link);
	field(block, 257, 8, magic);
	field(block, 345, 155, prefix);
	const sum = block.reduce((a, b) => a + b, 0);
	field(block, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
	return block;
}

function padded(data: Uint8Array): Uint8Array[] {
	const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
	return [data, new Uint8Array(pad)];
}

/** Each record is `<len> <key>=<value>\n`, where `len` counts the record's encoded bytes, its own digits included. */
function paxBody(records: Record<string, string | Uint8Array>): Uint8Array {
	const encoder = new TextEncoder();
	const parts: Uint8Array[] = [];
	for (const [key, value] of Object.entries(records)) {
		const raw = typeof value === "string" ? encoder.encode(value) : value;
		const head = encoder.encode(` ${key}=`);
		const restBytes = head.length + raw.length + 1;
		let len = restBytes + 1;
		while (`${len}`.length + restBytes !== len) len = `${len}`.length + restBytes;
		parts.push(encoder.encode(`${len}`), head, raw, encoder.encode("\n"));
	}
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

/** The archive's bytes, with the two zero blocks that end it. */
export function tarOf(entries: readonly TarEntry[]): Uint8Array {
	const parts: Uint8Array[] = [];
	for (const entry of entries) {
		switch (entry.type) {
			case "file": {
				const body = new TextEncoder().encode(entry.body ?? "");
				parts.push(header(entry.name, "0", body.length, entry.mode ?? 0o644, "", entry), ...padded(body));
				break;
			}
			case "dir": {
				const body = new TextEncoder().encode(entry.body ?? "");
				parts.push(header(entry.name, "5", body.length, 0o755), ...padded(body));
				break;
			}
			case "symlink":
				parts.push(header(entry.name, "2", 0, 0o777, entry.target));
				break;
			case "hardlink":
				parts.push(header(entry.name, "1", 0, 0o644, entry.target));
				break;
			case "fifo":
				parts.push(header(entry.name, "6", 0, 0o644));
				break;
			case "pax": {
				const body = paxBody(entry.records);
				parts.push(header("PaxHeader", "x", body.length, 0o644), ...padded(body));
				break;
			}
			case "longname": {
				const body = new TextEncoder().encode(`${entry.name}\0`);
				parts.push(header("././@LongLink", "L", body.length, 0o644), ...padded(body));
				break;
			}
		}
	}
	parts.push(new Uint8Array(BLOCK * 2));
	const total = parts.reduce((n, p) => n + p.length, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

/** `bytes` as a stream in chunks of `chunk` bytes, as a pipe delivers them. */
export function streamOf(bytes: Uint8Array, chunk = 700): ReadableStream<Uint8Array> {
	let at = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (at >= bytes.length) {
				controller.close();
				return;
			}
			controller.enqueue(bytes.slice(at, at + chunk));
			at += chunk;
		},
	});
}
