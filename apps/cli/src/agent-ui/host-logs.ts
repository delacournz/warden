import { join } from "node:path";
import {
	canReadDeviceLog,
	type DeviceLogQuery,
	type DeviceLogReply,
	deviceLogReplySchema,
	type ReadsDeviceLog,
	writeDeviceLog,
} from "@delacour/warden-e2e/devtools/device-log";
import { NATIVE_LOG } from "@delacour/warden-e2e/devtools/native-log";
import { logLines, shortenLine } from "@delacour/warden-e2e/devtools/native-log-tail";
import { redactLines } from "@delacour/warden-e2e/devtools/redact";
import type { Driver } from "@delacour/warden-e2e/driver/driver.types";
import { ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { sanitizeEntry } from "../dev-tui/ansi";
import { parseSince } from "./broker-client";
import type { UiDevice } from "./device";
import { DEFAULT_TAIL } from "./devtools-register";
import { fromDriver } from "./driver";
import { type UiError, uiError } from "./output";
import { uiDir } from "./paths";
import type { UiRunEnv } from "./run";
import { positiveInt } from "./snapshot-command";
import { readState } from "./state";

/**
 * `warden ui logs` on a host's device: there is no console collector there, so it reads the device's own log
 * (`nativeLog.window`, the last `--since`, default 5 minutes) for the app `ui open` recorded, else the whole device,
 * and writes it to `$WARDEN_HOME/ui/<udid>/native.log` with any crash reports. Credentials in
 * the log are masked in both unless `--show-secrets`.
 */

const DEFAULT_WINDOW_MS = 5 * 60_000;
const MAX_WINDOW_MS = 24 * 60 * 60_000;
/** all the host has for the read, its commands sharing it: a whole device's log takes far longer than a screen read */
const HOST_TIMEOUT_MS = 60_000;

export type HostLogsOptions = {
	since?: string;
	level?: string;
	grep?: string;
	limit?: string;
	metro?: string;
	bodies?: true;
	showSecrets?: true;
};

type HostLogsQuery = { lastMs: number; limit: number; level?: "error"; grep?: string };

type HostLogsPayload = {
	device: { udid: string; platform: UiDevice["platform"]; name?: string };
	result: { action: "logs"; source: "device"; app?: string; file: string; total: number; lines: string[] };
	text: string;
	warnings: string[];
};

function failed(code: "failed" | "unsupported", message: string): { success: false; error: UiError } {
	return { success: false, error: uiError(code, message) };
}

function usage(message: string, hint: string): { success: false; error: UiError } {
	return { success: false, error: uiError("usage", message, { hint }) };
}

/** What `ui logs` takes elsewhere that a device's own log has no equivalent of: no collector, no Metro, fewer levels. */
function unmapped(words: readonly string[], opts: HostLogsOptions): { success: false; error: UiError } | undefined {
	const forms = "on a host's device: logs [n] [--since <t>] [--level error] [--grep <text>] [--limit <n>]";
	const [first] = words;
	if (first !== undefined && !/^\d+$/.test(first))
		return usage(`ui logs ${first} does not apply to a host's device`, forms);
	if (opts.metro !== undefined) return usage("--metro does not apply to a host's device", forms);
	if (opts.bodies === true) return usage("--bodies does not apply to a host's device", forms);
	if (opts.level !== undefined && opts.level !== "error" && opts.level !== "debug") {
		return usage(`a host's device log cannot be filtered to --level ${opts.level}`, "--level error, or leave it out");
	}
	return undefined;
}

/** The flags as a window on the host's device log. */
function parseQuery(
	ctx: CommandContext,
	words: readonly string[],
	opts: HostLogsOptions
): Result<HostLogsQuery, UiError> {
	const refused = unmapped(words, opts);
	if (refused) return refused;
	const count = positiveInt(opts.limit === undefined ? "n" : "--limit", opts.limit ?? words[0] ?? String(DEFAULT_TAIL));
	if (!count.success) return count;
	const since = opts.since === undefined ? ok(undefined) : parseSince(opts.since, ctx.now());
	if (!since.success) return since;
	const window = since.data === undefined ? DEFAULT_WINDOW_MS : ctx.now() - since.data;
	return ok({
		lastMs: Math.min(Math.max(Math.round(window), 0), MAX_WINDOW_MS),
		limit: count.data,
		...(opts.level === "error" ? { level: "error" as const } : {}),
		...(opts.grep === undefined ? {} : { grep: opts.grep.toLowerCase() }),
	});
}

async function readWindow(driver: ReadsDeviceLog, query: DeviceLogQuery): Promise<Result<DeviceLogReply, UiError>> {
	const answered = fromDriver(await driver.deviceLog(query));
	if (!answered.success) return answered;
	const reply = deviceLogReplySchema.safeParse(answered.data);
	return reply.success ? ok(reply.data) : failed("failed", "the host's reply was not a log window");
}

type AppWindow = { reply: DeviceLogReply; app?: string; missing?: string };

/**
 * The window of `app`'s log; the whole device's when that app is no longer there (the record outlives an uninstall,
 * and a device id is reused). On iOS such a read gets no log, so only then is it asked whether the app is installed,
 * and the window is read again. Android answers the whole device's log for a package with no process, so it is asked
 * with a log too and the reply in hand is kept.
 */
async function readAppWindow(
	driver: Driver & ReadsDeviceLog,
	platform: UiDevice["platform"],
	query: DeviceLogQuery,
	app: string | undefined
): Promise<Result<AppWindow, UiError>> {
	const first = await readWindow(driver, app === undefined ? query : { ...query, app });
	if (!first.success) return first;
	const asked = { reply: first.data, ...(app === undefined ? {} : { app }) };
	const unread = first.data.log === undefined;
	if (app === undefined || (platform === "ios" && !unread)) return ok(asked);
	const installed = await driver.app.isInstalled(app);
	if (!installed.success || installed.data) return ok(asked);
	if (!unread) return ok({ reply: first.data, missing: app });
	const whole = await readWindow(driver, query);
	return whole.success ? ok({ reply: whole.data, missing: app }) : whole;
}

/** Every string inside `value` masked; the rest as it is. */
function redactStrings(value: unknown): unknown {
	if (typeof value === "string") return redactLines(value);
	if (Array.isArray(value)) return value.map(redactStrings);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redactStrings(inner)]));
}

/**
 * One line of a device's log masked. iOS writes one JSON object a line: its strings are masked unescaped and put back,
 * so the line still parses. A line with nothing to mask keeps its bytes.
 */
function redactLogLine(line: string): string {
	if (line.startsWith("{")) {
		try {
			const event: unknown = JSON.parse(line);
			const before = JSON.stringify(event);
			const after = JSON.stringify(redactStrings(event));
			return before === after ? line : after;
		} catch {
			// a cut line: masked as plain text
		}
	}
	return redactLines(line);
}

/** What the caller should know beside the lines. */
function logWarnings(problems: readonly string[], log: string, missing: string | undefined): string[] {
	return [
		...(missing === undefined ? [] : [`${missing} is not installed on this device: showing the whole device's log`]),
		...problems,
		...(log.startsWith("--- truncated:")
			? ["the window was too large: older lines were cut (narrow it with --since or --level error)"]
			: []),
	];
}

export async function hostLogs(
	ctx: CommandContext,
	device: UiDevice,
	env: UiRunEnv,
	words: readonly string[],
	opts: HostLogsOptions
): Promise<Result<HostLogsPayload, UiError>> {
	const query = parseQuery(ctx, words, opts);
	if (!query.success) return query;
	const driver = await env.driver();
	if (!driver.success) return driver;
	if (!canReadDeviceLog(driver.data)) return failed("unsupported", "this device's driver reads no device log");
	const { lastMs, level, grep, limit } = query.data;
	const read = await readAppWindow(
		driver.data,
		device.platform,
		{
			lastMs,
			timeoutMs: HOST_TIMEOUT_MS,
			// `--since` after a fix must not show the crash from before it
			crashWindow: true,
			...(level === undefined ? {} : { level }),
		},
		readState(ctx, device.udid).app
	);
	if (!read.success) return read;
	const { reply: raw, app, missing } = read.data;
	const reply: DeviceLogReply =
		raw.log === undefined || opts.showSecrets === true
			? raw
			: { ...raw, log: raw.log.split("\n").map(redactLogLine).join("\n") };
	const dir = uiDir(ctx, device.udid);
	const written = writeDeviceLog(dir, reply);
	const { log } = reply;
	if (log === undefined) return failed("failed", written.problems.join("; ") || "the host read no log");
	const matched = logLines(device.platform, log).filter((line) => !grep || line.toLowerCase().includes(grep));
	const lines = matched.slice(-limit);
	const file = join(dir, NATIVE_LOG);
	return ok({
		device: { udid: device.udid, platform: device.platform, name: device.name },
		result: {
			action: "logs",
			source: "device",
			...(app === undefined ? {} : { app }),
			file,
			total: matched.length,
			lines,
		},
		text:
			lines.length > 0
				? // the host's text: sanitised after the cut, so a cut sequence is dropped too (`lines` keeps it whole)
					lines.map((line) => sanitizeEntry(shortenLine(line, grep))).join("\n")
				: `no matching lines (full log: ${file})`,
		warnings: logWarnings(written.problems, log, missing),
	});
}
