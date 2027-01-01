import {
	parseStreamIn,
	type StreamEndReason,
	type StreamErrorCode,
	type StreamOut,
} from "@delacour/warden-embed/protocol";
import { ok, type Result } from "@delacour/warden-types/result";
import { resolveOwner } from "../claim-flags";
import { defineCommand } from "../command";
import { type CommandContext, type LineWriter, lineWriter } from "../context";
import type { EmbedDeps } from "../embed/sessions";
import type { EmbedSessions, FrameBatch } from "../embed/types";
import { reportError } from "../output";

/** What `warden stream` reaches the outside world through; tests inject every one. */
export type StreamDeps = {
	/** how the sessions reach the device */
	embed?: EmbedDeps;
	/** the host app's messages (default: this process's stdin) */
	input?: () => ReadableStream<Uint8Array>;
	/** where the lines go (default: this process's stdout) */
	out?: LineWriter;
	/** calls back when nobody reads the output any more (default: a stdout error) */
	onOutputGone?: (stop: () => void) => void;
};

type Opts = { watch?: true; force?: true; fps?: string; maxEdge?: string; maxBitrate?: string };
type Limits = { fps?: number; maxEdge?: number; bitrate?: number };

const EXIT_FAILED = 1;
const EXIT_REFUSED = 2;
const EXIT_LEASE_GONE = 11;
const STOP_SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

/** one read of the ring: enough for a second of video, small enough to stop soon when the reader falls behind */
const READ_BYTES = 1024 * 1024;
const READ_WAIT_MS = 1_000;
/** how often the lease is looked at while the reader is not taking anything */
const BLOCKED_WAIT_MS = 250;
/** how long the last inputs and the last line may take once the stream is ending */
const LAST_WORDS_MS = 500;

function intIn(flag: string, raw: string | undefined, min: number, max: number, extra?: number) {
	if (raw === undefined) return ok(undefined);
	const value = Number(raw);
	const fits = Number.isInteger(value) && ((value >= min && value <= max) || value === extra);
	const or = extra === undefined ? "" : ` (or ${extra})`;
	return fits && raw.trim() !== ""
		? ok(value)
		: { success: false as const, error: `${flag} must be an integer ${min}-${max}${or}` };
}

function parseLimits(opts: Opts): Result<Limits, string> {
	const fps = intIn("--fps", opts.fps, 1, 60);
	if (!fps.success) return fps;
	const maxEdge = intIn("--max-edge", opts.maxEdge, 160, 8192, 0);
	if (!maxEdge.success) return maxEdge;
	const bitrate = intIn("--max-bitrate", opts.maxBitrate, 100_000, 20_000_000);
	if (!bitrate.success) return bitrate;
	return ok({
		...(fps.data !== undefined ? { fps: fps.data } : {}),
		...(maxEdge.data !== undefined ? { maxEdge: maxEdge.data } : {}),
		...(bitrate.data !== undefined ? { bitrate: bitrate.data } : {}),
	});
}

type End = { reason: StreamEndReason; message?: string };

function endOf(batch: Exclude<FrameBatch, { state: "live" }>): End {
	switch (batch.state) {
		case "superseded":
			return { reason: "superseded" };
		case "lease_gone":
			return { reason: batch.reason === "released" ? "lease-released" : "lease-expired" };
		case "failed":
			return { reason: "source-failed", message: batch.message };
	}
}

const EXIT_CODES: Readonly<Record<StreamEndReason, number>> = {
	closed: 0,
	superseded: 0,
	"source-failed": EXIT_FAILED,
	"lease-released": EXIT_LEASE_GONE,
	"lease-expired": EXIT_LEASE_GONE,
};

type Run = {
	sessions: EmbedSessions;
	sessionId: string;
	out: LineWriter;
	say: (message: StreamOut) => void;
	/** aborted when the caller wants the stream closed; its session is closed with it */
	signal: AbortSignal;
};

/** Units to the output as they come, until the stream is over or the caller stops it. */
async function pump({ sessions, sessionId, out, say, signal }: Run): Promise<End> {
	let since = 0;
	/** set while the output has a backlog; units then wait in the ring, which drops to a key when it overflows */
	let draining: Promise<void> | undefined;
	for (;;) {
		if (out.backlogged()) {
			draining ??= out.drained().then(() => {
				draining = undefined;
			});
			await Promise.race([draining, Bun.sleep(BLOCKED_WAIT_MS)]);
		}
		const blocked = out.backlogged();
		const batch = await sessions.frames({
			sessionId,
			since,
			waitMs: blocked ? 0 : READ_WAIT_MS,
			batchMs: 0,
			maxBytes: READ_BYTES,
		});
		if (signal.aborted) return { reason: "closed" };
		if (!batch.success) return { reason: "source-failed", message: batch.error.message };
		if (batch.data.state !== "live") return endOf(batch.data);
		if (blocked) continue;
		for (const unit of batch.data.units) say({ t: "au", ...unit });
		since = batch.data.units.at(-1)?.seq ?? since;
	}
}

/** The caller's messages until `close` or the end of stdin; resolves once the inputs it sent were applied. */
async function listen(ctx: CommandContext, input: ReadableStream<Uint8Array>, run: Run): Promise<void> {
	const { sessions, sessionId, say } = run;
	const { lines } = await import("../stream/relay");
	const decoder = new TextDecoder();
	let last: Promise<unknown> = Promise.resolve();
	const apply = async (frame: string) => {
		const sent = await sessions.input({ sessionId, frame });
		if (sent.success) for (const refusal of sent.data.refused) say({ t: "input-error", ...refusal });
	};
	try {
		for await (const line of lines(input)) {
			const text = decoder.decode(line).trim();
			if (text === "") continue;
			const message = parseStreamIn(text);
			if (!message.success) say({ t: "input-error", type: "invalid", message: message.error });
			else if (message.data.t === "close") break;
			else if (message.data.t === "keyframe") void sessions.keyframe(sessionId);
			else last = apply(JSON.stringify(message.data.frame));
		}
	} catch (error) {
		ctx.err(`warden stream: stdin failed: ${error instanceof Error ? error.message : "unknown"}`);
	}
	await Promise.race([last, Bun.sleep(LAST_WORDS_MS)]);
}

async function stream(ctx: CommandContext, deps: StreamDeps, leaseId: string, opts: Opts): Promise<number> {
	const out = deps.out ?? lineWriter(process.stdout);
	const say = (message: StreamOut) => out.write(JSON.stringify(message));
	const refuse = (code: StreamErrorCode, message: string): number => {
		say({ t: "error", code, message });
		reportError(ctx, "stream", message);
		return code === "SOURCE" ? EXIT_FAILED : EXIT_REFUSED;
	};
	const limits = parseLimits(opts);
	if (!limits.success) return refuse("USAGE", limits.error);

	const abort = new AbortController();
	const stop = () => abort.abort();
	// `on`, not `once`, and until the device was let go: a second signal must not cut the cleanup short
	for (const signal of STOP_SIGNALS) process.on(signal, stop);
	(deps.onOutputGone ?? ((gone) => void process.stdout.on("error", gone)))(stop);

	const { createEmbedSessions } = await import("../embed/sessions");
	// the pump asks for frames for as long as the caller wants them, so nothing here is ever idle
	const sessions = createEmbedSessions(ctx, { ...deps.embed, idleMs: 0 });
	try {
		const opened = await sessions.open({
			leaseId,
			viewerId: `cli-${process.pid}`,
			owner: resolveOwner(ctx),
			watch: opts.watch === true,
			force: opts.force === true,
			...limits.data,
		});
		if (!opened.success) return refuse(opened.error.code, opened.error.message);
		const { sessionId, platform, name, screen, watch } = opened.data;
		say({ t: "hello", v: 1, platform, name, ...screen, watch });
		const { signal } = abort;
		// closing the session is what wakes the pump
		signal.addEventListener("abort", () => void sessions.close(sessionId), { once: true });
		if (signal.aborted) void sessions.close(sessionId);
		const run: Run = { sessions, sessionId, out, say, signal };
		void listen(ctx, deps.input?.() ?? Bun.stdin.stream(), run).then(stop);
		const end = await pump(run);
		say({ t: "end", ...end });
		await Promise.race([out.drained(), Bun.sleep(LAST_WORDS_MS)]);
		return EXIT_CODES[end.reason];
	} finally {
		await sessions.closeAll();
		for (const signal of STOP_SIGNALS) process.off(signal, stop);
	}
}

/**
 * `warden stream <leaseId>`: the caller's leased device as H.264 access units for another app to draw, and its input
 * back, one JSON object per line on stdout / stdin (`@delacour/warden-embed/protocol`). No WebRTC and no window. The
 * newest stream of a lease wins; the one before it ends `superseded`. While it runs it keeps the lease alive, and it
 * ends with it. `--force` borrows a lease a user's shell holds, as `warden ui --force` does, and does not extend it.
 * Exit 0 closed or superseded, 1 the device or its stream failed, 2 refused (usage, or the lease is
 * unknown, over, another session's or not on this machine), 11 the lease ended.
 */
export function createStreamCommand(deps: StreamDeps = {}) {
	return defineCommand({
		name: "stream",
		group: "Devices",
		summary: "stream your leased device to another app as H.264 NDJSON on stdout, input on stdin (for host apps)",
		register: (cmd, ctx, done) => {
			cmd
				.argument("<leaseId>", "your lease of a simulator / emulator on this machine")
				.option("--watch", "read-only: every input frame comes back as input-error")
				.option(
					"--force",
					"also open a lease a user holds from another shell (borrowed: never extended); never an agent's or CI's"
				)
				.option("--fps <n>", "frame rate cap, 1-60 (default 60)")
				.option("--max-edge <px>", "longest side of the picture, 160-8192, 0 = the device's own (default 1280)")
				.option("--max-bitrate <bps>", "encoder bit rate, 100000-20000000 (default 4000000)")
				.action(async (leaseId, opts) => done(await stream(ctx, deps, leaseId, opts)));
		},
	});
}

export const streamCommand = createStreamCommand();
