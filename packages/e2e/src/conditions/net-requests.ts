import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

/** One request the lease proxy decrypted, as a `results.jsonl` evidence line. Host, method, path (no query), status and duration only. */
export type NetRequestEvent = {
	type: "net-request";
	host: string;
	method: string;
	path: string;
	status: number;
	ms: number;
	at: number;
};

const requestLine = z.object({
	kind: z.literal("request"),
	host: z.string(),
	method: z.string(),
	path: z.string(),
	status: z.number(),
	ms: z.number(),
});

export type NetRequestDrainOptions = {
	/** the lease proxy's request log (`requestLogFor`) */
	logPath: string;
	/** the process's `results.jsonl` */
	resultsPath: string;
	now: () => number;
};

/** The bytes of `path` from `offset` on. */
function readFrom(path: string, offset: number, size: number): string {
	const buffer = Buffer.alloc(size - offset);
	const fd = openSync(path, "r");
	try {
		readSync(fd, buffer, 0, buffer.length, offset);
	} finally {
		closeSync(fd);
	}
	return buffer.toString("utf8");
}

/** One `net-request` JSON line per well-formed request line; only the five known fields are copied. */
function toEvents(lines: string, now: number): string[] {
	const events: string[] = [];
	for (const line of lines.split("\n")) {
		let json: unknown;
		try {
			json = JSON.parse(line);
		} catch {
			continue;
		}
		const parsed = requestLine.safeParse(json);
		if (!parsed.success) continue;
		const { host, method, path, status, ms } = parsed.data;
		const event: NetRequestEvent = { type: "net-request", host, method, path, status, ms, at: now };
		events.push(JSON.stringify(event));
	}
	return events;
}

/**
 * `drain()` copies the lines the proxy appended to its request log since the last call into `results.jsonl` as
 * `net-request` events. The proxy outlives spec processes, so the spec side keeps the read offset. A partial last
 * line waits for its newline. Evidence only: it never throws.
 */
export function createNetRequestDrain(o: NetRequestDrainOptions): () => void {
	let offset = 0;
	let pending = "";
	return () => {
		try {
			const size = statSync(o.logPath).size;
			if (size < offset) {
				offset = 0;
				pending = "";
			}
			if (size === offset) return;
			const text = pending + readFrom(o.logPath, offset, size);
			offset = size;
			const cut = text.lastIndexOf("\n");
			pending = text.slice(cut + 1);
			const events = toEvents(text.slice(0, cut + 1), o.now());
			if (events.length === 0) return;
			mkdirSync(dirname(o.resultsPath), { recursive: true });
			appendFileSync(o.resultsPath, `${events.join("\n")}\n`);
		} catch {
			// no log yet, or unreadable: nothing to report
		}
	};
}
