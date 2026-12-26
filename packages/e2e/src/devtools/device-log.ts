import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Exec } from "@delacour/warden-core/exec";
import { z } from "zod";
import type { Driver, DriverResult, Platform } from "../driver/driver.types";
import { driverError } from "../driver/errors";
import { captureNativeLog, keepHead, keepTail, NATIVE_LOG, type NativeLogDeps, type NativeTarget } from "./native-log";

/**
 * A window of a device's log (one app's, or all of it), read where the device is and carried back over the driver channel
 * (`nativeLog.window`, served by a host's `__driver-serve`). The window is relative (`lastMs`), so the two machines'
 * clocks need not agree.
 */

export const DEVICE_LOG_OP = "nativeLog.window";

/** Most UTF-8 bytes of log and crash report text one reply carries; past it text is cut and marked. */
export const DEVICE_LOG_MAX_BYTES = 4_000_000;

/** The newest crash reports one reply carries. */
const MAX_REPORTS = 10;
const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 60_000;
/** most of the caller's wait kept back for the reply to reach it */
const MAX_REPLY_MARGIN_MS = 3_000;

const requestSchema = z.object({
	/** the device's id: must be the one this channel serves */
	device: z.string().min(1),
	/** bundle id (iOS) or package (Android); absent = the whole device's log */
	app: z
		.string()
		.regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*$/)
		.optional(),
	lastMs: z.number().int().min(0).max(MAX_WINDOW_MS),
	/** `error` keeps errors and faults only; default everything */
	level: z.enum(["all", "error"]).optional(),
	/**
	 * Android: the crash buffer from the window's start, not the lease's. Off for a failing spec's evidence, where a
	 * crash before the attempt may be why it failed. A host that does not know the field reads from the lease.
	 */
	crashWindow: z.boolean().optional(),
	/** how long the caller waits for the reply; the serving machine's commands finish (or are killed) before it */
	timeoutMs: z.number().int().positive().optional(),
});

export type DeviceLogRequest = z.infer<typeof requestSchema>;

/** What a caller asks; the driver adds which device. */
export type DeviceLogQuery = Omit<DeviceLogRequest, "device">;

export const deviceLogReplySchema = z.object({
	/** the log; absent when it could not be read (see `problems`) */
	log: z.string().optional(),
	/** iOS crash reports of the app in the window */
	reports: z.array(z.object({ name: z.string(), text: z.string() })),
	/** the last readable lines, errors first */
	tail: z.array(z.string()),
	problems: z.array(z.string()),
});

export type DeviceLogReply = z.infer<typeof deviceLogReplySchema>;

/** A driver whose device's log can be read where it runs (a remote driver). */
export type ReadsDeviceLog = {
	deviceLog(query: DeviceLogQuery, opts?: { timeoutMs?: number }): DriverResult<unknown>;
};

export function canReadDeviceLog<D extends Driver>(driver: D): driver is D & ReadsDeviceLog {
	return typeof Reflect.get(driver, "deviceLog") === "function";
}

export type DeviceLogService = { window(params: unknown): DriverResult<DeviceLogReply> };

export type DeviceLogServiceOptions = {
	deps: NativeLogDeps;
	/** the one device that may be asked about */
	device: { platform: Platform; id: string };
	/** whether the caller still holds that device's lease */
	held: () => boolean;
	/** when that lease began: nothing older is read, whatever the request asks; undefined = not known, no clamp */
	leasedAt?: () => number | undefined;
	now?: () => number;
	/** reads a crash report (tests) */
	readFile?: (path: string) => string;
};

/**
 * Whether a crash report is of a process on simulator `udid`. The reports directory holds every crash of the serving
 * machine's user (its own apps, other leases running the same app), so one that does not name this simulator stays.
 */
function ofSimulator(report: string, udid: string): boolean {
	const named = report.matchAll(/CoreSimulator(?:\.SimDevice\.|\\?\/Devices\\?\/)([0-9A-Za-z-]+)/g);
	return [...named].some((match) => match[1] === udid);
}

function target(device: DeviceLogServiceOptions["device"], app: string | undefined): NativeTarget {
	return device.platform === "ios"
		? { platform: "ios", udid: device.id, ...(app === undefined ? {} : { bundleId: app }) }
		: { platform: "android", serial: device.id, ...(app === undefined ? {} : { pkg: app }) };
}

/**
 * The newest {@link MAX_REPORTS} of `reports` (oldest first), cut to share `room` bytes, each keeping its start: the
 * header and the crashed thread are there. The newest takes its share first.
 */
function fitReports(reports: DeviceLogReply["reports"], room: number): DeviceLogReply["reports"] {
	let left = room;
	return reports
		.slice(-MAX_REPORTS)
		.reverse()
		.map(({ name, text }) => {
			const head = keepHead(text, Math.max(left, 0));
			left -= Buffer.byteLength(head, "utf8");
			return { name, text: head };
		})
		.reverse();
}

/**
 * `exec` whose commands share one deadline, short enough of the caller's `waitMs` for the reply to still reach it: a
 * slow `log show` is killed, and what was read besides it (crash reports, the reason) is answered.
 */
function withinWait(exec: Exec, waitMs: number): Exec {
	const margin = Math.min(Math.ceil(waitMs / 4), MAX_REPLY_MARGIN_MS);
	const deadline = performance.now() + waitMs - margin;
	return async (cmd, opts) => {
		const left = Math.floor(deadline - performance.now());
		const limit = Math.max(Math.min(opts?.timeoutMs ?? left, left), 0);
		const started = performance.now();
		// a limit of 0 would mean none to the process runner: what there is no time for does not start
		const res = limit > 0 ? await exec(cmd, { ...opts, timeoutMs: limit }) : undefined;
		if (res !== undefined && (res.exitCode === 0 || performance.now() - started < limit)) return res;
		return { exitCode: res?.exitCode ?? 124, stdout: "", stderr: `timed out after ${limit}ms` };
	};
}

/** `captureNativeLog` into memory, then cut to {@link DEVICE_LOG_MAX_BYTES}. */
async function collect(options: DeviceLogServiceOptions, request: DeviceLogRequest): Promise<DeviceLogReply> {
	const read = options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
	const nowMs = (options.now ?? Date.now)();
	// a reused device still holds the previous leaseholder's logs and crash reports
	const floorMs = options.leasedAt?.();
	let log: string | undefined;
	const reports: DeviceLogReply["reports"] = [];
	let others = 0;
	const waitMs = request.timeoutMs === undefined ? undefined : Math.min(request.timeoutMs, MAX_TIMEOUT_MS);
	const capture = await captureNativeLog(
		target(options.device, request.app),
		{
			...options.deps,
			...(waitMs === undefined ? {} : { exec: withinWait(options.deps.exec, waitMs) }),
			fs: {
				listReports: (dir) => options.deps.fs.listReports(dir),
				write: (_path, text) => {
					log = text;
				},
				copy: (from, to) => {
					const text = read(from);
					if (ofSimulator(text, options.device.id)) reports.push({ name: basename(to), text });
					else others += 1;
				},
			},
		},
		{
			dir: "",
			sinceMs: Math.max(nowMs - request.lastMs, floorMs ?? 0),
			nowMs,
			...(floorMs === undefined ? {} : { floorMs }),
			...(request.level !== undefined ? { level: request.level } : {}),
			...(request.crashWindow ? { crashWindow: true as const } : {}),
			...(waitMs === undefined ? {} : { timeoutMs: waitMs }),
		}
	);
	const kept = log === undefined ? undefined : keepTail(log, DEVICE_LOG_MAX_BYTES);
	const room = DEVICE_LOG_MAX_BYTES - Buffer.byteLength(kept ?? "", "utf8");
	const dropped = reports.length - MAX_REPORTS;
	const notes = [
		...(others > 0 ? [`native log: left out ${others} crash report(s) that do not name this simulator`] : []),
		...(dropped > 0 ? [`native log: left out ${dropped} older crash report(s), ${MAX_REPORTS} are sent at most`] : []),
	];
	return {
		...(kept !== undefined ? { log: kept } : {}),
		reports: fitReports(reports, room),
		tail: capture.tail,
		problems: [...capture.problems, ...notes],
	};
}

function refuse(message: string, reason: "bad_params" | "not_leased" | "busy") {
	const error = driverError("E_BAD_REQUEST", message, { retryable: reason === "busy", detail: { reason } });
	return { success: false as const, error };
}

/** Serves `nativeLog.window` for one device, one read at a time. */
export function createDeviceLogService(options: DeviceLogServiceOptions): DeviceLogService {
	let reading = false;
	return {
		async window(params) {
			const parsed = requestSchema.safeParse(params);
			if (!parsed.success) return refuse(`bad ${DEVICE_LOG_OP} request`, "bad_params");
			if (parsed.data.device !== options.device.id || !options.held()) {
				return refuse(`${parsed.data.device} is not the device of this session's lease`, "not_leased");
			}
			if (reading) return refuse("a log window is already being read, try again", "busy");
			reading = true;
			try {
				return { success: true, data: await collect(options, parsed.data) };
			} finally {
				reading = false;
			}
		},
	};
}

/** A crash report's name as it may be written here: a bare `.ips` file name, never a path. */
const REPORT_NAME = /^[A-Za-z0-9_][^/\\]*\.ips$/;

/** A reply's files into `dir`; the serving machine's names are not trusted. */
export function writeDeviceLog(
	dir: string,
	reply: DeviceLogReply
): { files: string[]; tail: string[]; problems: string[] } {
	const files: string[] = [];
	const problems = [...reply.problems];
	const save = (name: string, text: string) => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, name), text);
		files.push(name);
	};
	if (reply.log !== undefined) save(NATIVE_LOG, reply.log);
	for (const report of reply.reports) {
		if (REPORT_NAME.test(report.name)) save(report.name, report.text);
		else problems.push(`native log: refused a crash report named ${JSON.stringify(report.name)}`);
	}
	return { files, tail: reply.tail, problems };
}
