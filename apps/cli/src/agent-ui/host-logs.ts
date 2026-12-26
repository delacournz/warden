import { join } from "node:path";
import { canReadDeviceLog, deviceLogReplySchema, writeDeviceLog } from "@delacour/warden-e2e/devtools/device-log";
import { NATIVE_LOG } from "@delacour/warden-e2e/devtools/native-log";
import { logLines, shortenLine } from "@delacour/warden-e2e/devtools/native-log-tail";
import { ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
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
 * and writes it to `$WARDEN_HOME/ui/<udid>/native.log` with any crash reports.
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
	const app = readState(ctx, device.udid).app;
	const answered = fromDriver(
		await driver.data.deviceLog({
			lastMs,
			timeoutMs: HOST_TIMEOUT_MS,
			// `--since` after a fix must not show the crash from before it
			crashWindow: true,
			...(app === undefined ? {} : { app }),
			...(level === undefined ? {} : { level }),
		})
	);
	if (!answered.success) return answered;
	const reply = deviceLogReplySchema.safeParse(answered.data);
	if (!reply.success) return failed("failed", "the host's reply was not a log window");
	const dir = uiDir(ctx, device.udid);
	const written = writeDeviceLog(dir, reply.data);
	const { log } = reply.data;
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
				? lines.map((line) => shortenLine(line, grep)).join("\n")
				: `no matching lines (full log: ${file})`,
		warnings: log.startsWith("--- truncated:")
			? [
					...written.problems,
					"the window was too large: older lines were cut (narrow it with --since or --level error)",
				]
			: written.problems,
	});
}
