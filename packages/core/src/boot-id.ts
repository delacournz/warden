import { readFileSync } from "node:fs";
import { uptime } from "node:os";

/**
 * Which boot of this machine is running, as `<kind>:<value>`: `bootsession` (macOS `kern.bootsessionuuid`), `boot_id`
 * (Linux `/proc/sys/kernel/random/boot_id`), or `boottime` (epoch ms) where neither can be read. The two ids change on
 * every boot and never with the clock. The kind is part of the value because only values of one kind compare.
 */
export type BootId = string;

export type BootIdDeps = {
	platform: string;
	/** the value of a sysctl, undefined when it cannot be read */
	sysctl: (name: string) => string | undefined;
	/** a file's text, undefined when it cannot be read */
	readFile: (path: string) => string | undefined;
	/** when this machine booted (epoch ms) */
	bootTime: () => number;
};

/**
 * How far apart two boot times may be and still be one boot. The boot time is computed from the wall clock, which is
 * corrected after boot (by 6 to 8 s on a measured Mac). Two real boots closer together than this read as one, and then
 * the lease only falls back to its heartbeat and pid; the opposite mistake would take a live lease away.
 */
export const BOOT_TIME_TOLERANCE_MS = 60_000;

const SYSCTL_TIMEOUT_MS = 2_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const realDeps: BootIdDeps = {
	platform: process.platform,
	sysctl: (name) => {
		const run = Bun.spawnSync(["/usr/sbin/sysctl", "-n", name], { stderr: "ignore", timeout: SYSCTL_TIMEOUT_MS });
		return run.success ? run.stdout.toString() : undefined;
	},
	readFile: (path) => readFileSync(path, "utf8"),
	bootTime: () => Date.now() - uptime() * 1000,
};

function attempt<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

function sessionId(deps: BootIdDeps): BootId | undefined {
	const [kind, raw] =
		deps.platform === "darwin"
			? ["bootsession", attempt(() => deps.sysctl("kern.bootsessionuuid"))]
			: ["boot_id", attempt(() => deps.readFile("/proc/sys/kernel/random/boot_id"))];
	const id = raw?.trim().toLowerCase();
	return id !== undefined && UUID.test(id) ? `${kind}:${id}` : undefined;
}

/** This boot's identity; undefined when not even the boot time can be read. Never throws. */
export function readBootId(deps: BootIdDeps = realDeps): BootId | undefined {
	const id = sessionId(deps);
	if (id !== undefined) return id;
	const at = attempt(deps.bootTime);
	return at !== undefined && Number.isFinite(at) ? `boottime:${Math.round(at)}` : undefined;
}

let current: { id: BootId | undefined } | undefined;

/** `readBootId`, read once per process on first use (a process never outlives its boot). */
export function currentBootId(): BootId | undefined {
	current ??= { id: readBootId() };
	return current.id;
}

/** Whether `recorded` is certainly another boot than `now`; false when either is missing or they do not compare. */
export function fromEarlierBoot(recorded: BootId | undefined, now: BootId | undefined): boolean {
	if (recorded === undefined || now === undefined) return false;
	const kind = recorded.slice(0, recorded.indexOf(":") + 1);
	if (kind === "" || !now.startsWith(kind)) return false;
	if (kind !== "boottime:") return recorded !== now;
	return Math.abs(Number(recorded.slice(kind.length)) - Number(now.slice(kind.length))) > BOOT_TIME_TOLERANCE_MS;
}
