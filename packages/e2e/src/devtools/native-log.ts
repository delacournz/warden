import { copyFileSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Exec, ExecResult } from "@delacour/warden-core/exec";
import { adbShellArgv } from "@delacour/warden-core/shell-words";
import { androidTail, iosTail, unresolvedShare } from "./native-log-tail";

export const NATIVE_LOG = "native.log";

/**
 * The app a failing attempt ran: `native.log` and crash reports are read for it only. Without one, the whole device's
 * log and every crash report in the window.
 */
export type NativeTarget =
	| { platform: "ios"; udid: string; bundleId?: string }
	| { platform: "android"; serial: string; pkg?: string };

export type CrashReport = { name: string; mtimeMs: number };

/** Filesystem seam: where crash reports are read from and `native.log` goes. */
export type NativeFs = {
	listReports(dir: string): CrashReport[];
	copy(from: string, to: string): void;
	write(path: string, text: string): void;
};

export type NativeLogDeps = {
	exec: Exec;
	/** path of the `adb` binary */
	adb: string;
	fs: NativeFs;
	/** `~/Library/Logs/DiagnosticReports` */
	reportsDir: string;
};

export type NativeLogWindow = {
	/** the attempt's directory; files are written into it */
	dir: string;
	/** when the attempt started (ms since epoch) */
	sinceMs: number;
	nowMs: number;
	/** nothing logged or crashed before this is read, slack included (the caller's lease began then) */
	floorMs?: number;
	/** Android: read the crash buffer from where the main log starts (default: all of it, from `floorMs`) */
	crashWindow?: true;
	timeoutMs?: number;
	/** `error` keeps errors and faults only (crash reports and the crash buffer are kept whole); default everything */
	level?: "all" | "error";
};

export type NativeCapture = {
	files: string[];
	problems: string[];
	/** the last readable lines (errors first, at most 20) to print next to the failure */
	tail: string[];
};

/** `log config` flag name for the opt-out of private data on the simulator. */
export const NATIVE_PRIVATE_DATA_ENV = "WARDEN_NATIVE_LOG_PRIVATE";

/**
 * Makes sure the simulator's own logd keeps `%{private}` values readable (`log config --mode private_data:on`)
 * so `native.log` shows them instead of `<private>`. It must be set before the app logs: what logd redacts when
 * it writes cannot be recovered when it is read. Skipped when `log config --status` already lists `PRIVATE_DATA`
 * (the case on the iOS 27.0 simulator, which refuses the change with "Simulator unable to set system mode").
 * The sim is a leased, disposable test device. Resolves with a problem string, never throws.
 */
export async function enableNativePrivateData(udid: string, exec: Exec, timeoutMs = DEFAULT_TIMEOUT_MS) {
	const log = (...args: string[]) => exec(["xcrun", "simctl", "spawn", udid, "log", ...args], { timeoutMs });
	try {
		const status = await log("config", "--status");
		if (status.exitCode === 0 && status.stdout.includes("PRIVATE_DATA")) return undefined;
		const res = await log("config", "--mode", "private_data:on");
		return res.exitCode === 0 ? undefined : `native log: ${failed("log config private_data:on", res)}`;
	} catch (cause) {
		return `native log: private_data:on: ${cause instanceof Error ? cause.message : String(cause)}`;
	}
}

/** Fewer than this many events is too small a sample to call a log unresolved. */
const UNRESOLVED_MIN_EVENTS = 10;

const DEFAULT_TIMEOUT_MS = 10_000;
/** `log show` slack so lines logged just before the attempt (the launch) are kept */
const SLACK_S = 5;
/** keep the tail of a runaway log */
const MAX_BYTES = 2_000_000;
/** room the truncation marker takes out of a cap */
const MARKER_BYTES = 120;

export function realNativeFs(): NativeFs {
	return {
		listReports: (dir) => {
			try {
				return readdirSync(dir).map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }));
			} catch {
				return [];
			}
		},
		// the attempt dir may not exist yet: nothing else wrote there when the driver never opened
		copy: (from, to) => {
			mkdirSync(dirname(to), { recursive: true });
			copyFileSync(from, to);
		},
		write: (path, text) => {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, text);
		},
	};
}

export function realNativeLogDeps(exec: Exec, adb: string): NativeLogDeps {
	return { exec, adb, fs: realNativeFs(), reportsDir: join(homedir(), "Library", "Logs", "DiagnosticReports") };
}

const marker = (cut: number, where: "start" | "end", cap: number): string =>
	`--- truncated: ${cut} bytes cut from the ${where}, cap ${cap} bytes ---`;

/** A byte that continues a UTF-8 sequence: never cut in front of one. */
const continues = (byte: number | undefined): boolean => ((byte ?? 0) & 0xc0) === 0x80;

/** The end of `text` within `cap` UTF-8 bytes, starting on a whole line where it can, marked when cut. */
export function keepTail(text: string, cap: number): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= cap) return text;
	const from = bytes.length - Math.max(cap - MARKER_BYTES, 0);
	const newline = bytes.indexOf(10, from);
	let start = newline >= 0 && newline + 1 < bytes.length ? newline + 1 : from;
	while (start < bytes.length && continues(bytes[start])) start += 1;
	return `${marker(start, "start", cap)}\n${bytes.subarray(start).toString("utf8")}`;
}

/** The start of `text` within `cap` UTF-8 bytes, marked when cut. */
export function keepHead(text: string, cap: number): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= cap) return text;
	let end = Math.max(cap - MARKER_BYTES, 0);
	while (end > 0 && continues(bytes[end])) end -= 1;
	return `${bytes.subarray(0, end).toString("utf8")}\n${marker(bytes.length - end, "end", cap)}\n`;
}

function failed(what: string, res: ExecResult): string {
	return `${what}: exit ${res.exitCode} ${res.stderr.trim().split("\n")[0] ?? ""}`.trim();
}

/** `Example.app/Info.plist` → `CFBundleExecutable`, the process name `log show` filters on. */
async function iosProcessName(udid: string, bundleId: string, exec: Exec, timeoutMs: number) {
	const container = await exec(["xcrun", "simctl", "get_app_container", udid, bundleId, "app"], { timeoutMs });
	const app = container.stdout.trim();
	if (container.exitCode !== 0 || !app) return { error: failed(`app container of ${bundleId}`, container) };
	const name = await exec(["plutil", "-extract", "CFBundleExecutable", "raw", "-o", "-", join(app, "Info.plist")], {
		timeoutMs,
	});
	const exe = name.stdout.trim();
	return name.exitCode === 0 && exe ? { exe } : { error: failed("CFBundleExecutable", name) };
}

function iosPredicate(exe: string | undefined, level: NativeLogWindow["level"]): string | undefined {
	const severe = "messageType == error OR messageType == fault";
	if (exe === undefined) return level === "error" ? severe : undefined;
	return level === "error" ? `process == "${exe}" AND (${severe})` : `process == "${exe}"`;
}

async function iosNativeLog(
	target: Extract<NativeTarget, { platform: "ios" }>,
	deps: NativeLogDeps,
	win: NativeLogWindow,
	timeoutMs: number
): Promise<NativeCapture> {
	const capture: NativeCapture = { files: [], problems: [], tail: [] };
	const proc =
		target.bundleId === undefined
			? { exe: undefined, error: undefined }
			: await iosProcessName(target.udid, target.bundleId, deps.exec, timeoutMs);
	if (proc.error !== undefined) {
		capture.problems.push(`native log: ${proc.error}`);
		return capture;
	}
	const asked = Math.ceil((win.nowMs - win.sinceMs) / 1000) + SLACK_S;
	const seconds =
		win.floorMs === undefined ? asked : Math.max(Math.min(asked, Math.floor((win.nowMs - win.floorMs) / 1000)), 1);
	const predicate = iosPredicate(proc.exe, win.level);
	const show = await deps.exec(
		[
			"xcrun",
			"simctl",
			"spawn",
			target.udid,
			"log",
			"show",
			"--style",
			"ndjson",
			"--info",
			// every process at debug level is far more than the cap keeps
			...(proc.exe === undefined ? [] : ["--debug"]),
			"--last",
			`${seconds}s`,
			...(predicate === undefined ? [] : ["--predicate", predicate]),
		],
		{ timeoutMs }
	);
	if (show.exitCode === 0) {
		deps.fs.write(join(win.dir, NATIVE_LOG), keepTail(show.stdout, MAX_BYTES));
		capture.files.push(NATIVE_LOG);
		capture.tail = iosTail(show.stdout);
		const { unresolved, total } = unresolvedShare(show.stdout);
		if (total >= UNRESOLVED_MIN_EVENTS && unresolved * 2 > total) {
			capture.problems.push(
				`native log: ${unresolved} of ${total} messages unresolved (<compose failure>): the simulator runtime's shared cache could not be read back`
			);
		}
	} else {
		capture.problems.push(`native log: ${failed("log show", show)}`);
	}
	// oldest first: `readdir` order is not age order
	for (const report of [...deps.fs.listReports(deps.reportsDir)].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
		if (!report.name.startsWith(proc.exe ?? "") || !report.name.endsWith(".ips") || report.mtimeMs < win.sinceMs)
			continue;
		deps.fs.copy(join(deps.reportsDir, report.name), join(win.dir, report.name));
		capture.files.push(report.name);
	}
	return capture;
}

/** `--pid` of the running app; none when it is gone (the whole log then holds its last lines). */
async function androidPidArg(serial: string, pkg: string, deps: NativeLogDeps, timeoutMs: number): Promise<string[]> {
	const pid = await deps.exec(adbShellArgv([deps.adb, "-s", serial], ["pidof", pkg]), { timeoutMs });
	const first = pid.stdout.trim().split(/\s+/)[0] ?? "";
	return pid.exitCode === 0 && /^\d+/.test(first) ? [`--pid=${first}`] : [];
}

async function androidNativeLog(
	target: Extract<NativeTarget, { platform: "android" }>,
	deps: NativeLogDeps,
	win: NativeLogWindow,
	timeoutMs: number
): Promise<NativeCapture> {
	const capture: NativeCapture = { files: [], problems: [], tail: [] };
	const adb = (...args: string[]) => deps.exec([deps.adb, "-s", target.serial, ...args], { timeoutMs });
	const pidArg = target.pkg === undefined ? [] : await androidPidArg(target.serial, target.pkg, deps, timeoutMs);
	const epoch = (ms: number) => (ms / 1000).toFixed(3);
	const since = epoch(Math.max(win.sinceMs - SLACK_S * 1000, win.floorMs ?? 0));
	const severity = win.level === "error" ? ["*:E"] : [];
	// the crash buffer first: it is small, and a slow main log must not leave it without time
	const leaseStart = win.floorMs === undefined ? [] : ["-T", epoch(win.floorMs)];
	const crashFrom = win.crashWindow ? ["-T", since] : leaseStart;
	const crash = await adb("logcat", "-d", "-b", "crash", "-v", "epoch", ...crashFrom);
	const main = await adb("logcat", "-d", "-v", "epoch", ...pidArg, "-T", since, ...severity);
	if (main.exitCode !== 0 && crash.exitCode !== 0) {
		capture.problems.push(`native log: ${failed("logcat", main)}`);
		return capture;
	}
	// the crash buffer alone is not the log: say why the rest is missing
	if (main.exitCode !== 0) capture.problems.push(`native log: ${failed("logcat", main)}`);
	const sections = [
		main.exitCode === 0 ? main.stdout : "",
		crash.exitCode === 0 ? `--- crash buffer ---\n${crash.stdout}` : "",
	];
	deps.fs.write(join(win.dir, NATIVE_LOG), keepTail(sections.filter(Boolean).join("\n"), MAX_BYTES));
	capture.files.push(NATIVE_LOG);
	capture.tail = androidTail(sections.filter(Boolean).join("\n"));
	return capture;
}

/**
 * `native.log` (and iOS `.ips` crash reports) for a failed attempt, read after the fact: iOS
 * `simctl spawn log show` (inside the simulator, so format strings resolve against the runtime's own shared cache)
 * for the app's process over the attempt's window, Android `logcat -d` for its pid
 * plus the crash buffer. Reading afterwards needs no stream to start, stop or leak. Never throws.
 */
export async function captureNativeLog(
	target: NativeTarget,
	deps: NativeLogDeps,
	win: NativeLogWindow
): Promise<NativeCapture> {
	const timeoutMs = win.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	try {
		return target.platform === "ios"
			? await iosNativeLog(target, deps, win, timeoutMs)
			: await androidNativeLog(target, deps, win, timeoutMs);
	} catch (cause) {
		return {
			files: [],
			problems: [`native log: ${cause instanceof Error ? cause.message : String(cause)}`],
			tail: [],
		};
	}
}
