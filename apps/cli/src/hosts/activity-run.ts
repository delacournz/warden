import { parseDuration } from "@delacour/warden-core/duration";
import type { LeaseEvent } from "@delacour/warden-core/lease-events";
import { type EventsDeps, eventDetail, FOLLOW_POLL_MS, formatAt, sigintDeps } from "../commands/events";
import type { CommandContext } from "../context";
import { sanitizeLine } from "../dev-tui/ansi";
import { emit, note, plural, reportError } from "../output";
import { type ActivityEntry, readActivity } from "./activity-log";

export type HostLogsFlags = { since?: string; follow?: true; json?: true };

type LogEntry = ActivityEntry | { kind: "lease"; at: number; event: LeaseEvent };

const SCOPE = "host logs";
const DEFAULT_SINCE_MS = 86_400_000;
const KIND_WIDTH = 8;

const lease = (event: LeaseEvent): LogEntry => ({ kind: "lease", at: event.at, event });
const byTime = (entries: LogEntry[]) => entries.sort((a, b) => a.at - b.at);

/** Words, names and labels come from other machines: no escape sequence, colours included, reaches the terminal. */
const plain = (text: string) => sanitizeLine(Bun.stripANSI(text));

function caller(e: { user?: string; machineId?: string }): string {
	return e.user === undefined ? "unknown" : `${e.user}@${(e.machineId ?? "").slice(0, 8)}`;
}

/** A lease owner key; another machine's (`host:[machineId, user, org]`) reads as its commands do. */
function ownerText(key: string | undefined): string | undefined {
	if (!key?.startsWith("host:")) return key;
	try {
		const parts: unknown = JSON.parse(key.slice("host:".length));
		if (!Array.isArray(parts)) return key;
		const [machineId, user]: unknown[] = parts;
		return typeof machineId === "string" && typeof user === "string" ? caller({ machineId, user }) : key;
	} catch {
		return key;
	}
}

function describe(e: LogEntry): { kind: string; text: string } {
	switch (e.kind) {
		case "uplink":
			return { kind: "uplink", text: e.text };
		case "command": {
			const asked = `${caller(e)}  ${e.argv.join(" ")}`;
			return e.refused === undefined
				? { kind: "command", text: asked }
				: { kind: "refused", text: `${asked}  (${e.refused})` };
		}
		case "lease": {
			const { type, leaseId, ownerKey, label } = e.event;
			const parts = [type, leaseId, ownerText(ownerKey), label, eventDetail(e.event)];
			return { kind: "lease", text: parts.filter((p) => p !== undefined && p !== "").join("  ") };
		}
	}
}

function line(ctx: CommandContext, e: LogEntry): string {
	const { color } = ctx.ui;
	const { kind, text } = describe(e);
	const shown = kind.padEnd(KIND_WIDTH);
	return `${color.dim(formatAt(e.at, ctx.now()))}  ${kind === "refused" ? color.yellow(shown) : shown}  ${plain(text)}`;
}

/**
 * `warden host logs`, on the host: the commands other machines ran here, the uplink's status lines and the lease
 * events, merged by time. Every caller's commands are in it, so it is not one a laptop may run over `warden host run`.
 */
export async function hostLogs(ctx: CommandContext, flags: HostLogsFlags, deps: EventsDeps): Promise<number> {
	let since = flags.follow ? ctx.now() : ctx.now() - DEFAULT_SINCE_MS;
	if (flags.since !== undefined) {
		const asked = parseDuration(flags.since);
		if (!asked.success) {
			reportError(ctx, SCOPE, `--since: ${asked.error}`);
			return 1;
		}
		since = ctx.now() - asked.data;
	}
	const store = ctx.store();
	const events = store.listEvents({});
	const activity = readActivity(ctx.env);
	const first = byTime([...activity.entries, ...events.map(lease)].filter((e) => e.at >= since));
	if (!flags.follow) {
		const text = first.length === 0 ? ctx.ui.color.dim("no activity") : first.map((e) => line(ctx, e)).join("\n");
		emit(ctx, flags.json === true, { entries: first }, text, {
			scope: SCOPE,
			detail: plural(first.length, "entry", "entries"),
		});
		return 0;
	}
	const print = (entries: LogEntry[]) => {
		for (const e of entries) ctx.out(flags.json ? JSON.stringify(e) : line(ctx, e));
	};
	print(first);
	if (!flags.json) note(ctx, "following: commands from other machines, the uplink and leases (Ctrl-C stops)");
	let { cursor } = activity;
	let lastId = events.at(-1)?.id ?? 0;
	while (!deps.aborted()) {
		await deps.sleep(FOLLOW_POLL_MS);
		const fresh = store.listEvents({ afterId: lastId });
		const read = readActivity(ctx.env, cursor);
		lastId = fresh.at(-1)?.id ?? lastId;
		cursor = read.cursor;
		print(byTime([...read.entries, ...fresh.map(lease)]));
	}
	return 0;
}

/** {@link hostLogs} until Ctrl-C. */
export async function runHostLogs(ctx: CommandContext, flags: HostLogsFlags): Promise<number> {
	const deps = sigintDeps();
	try {
		return await hostLogs(ctx, flags, deps);
	} finally {
		deps.stop();
	}
}
