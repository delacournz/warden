import { readFileSync } from "node:fs";

/**
 * When a process started, in ms since the epoch (`now`'s clock). A shell that runs its last command in place (exec)
 * keeps its start time, so this tells a lease that process's shell claimed from one an earlier holder of the same pid
 * left behind. Linux reads `/proc` (no spawn); elsewhere `ps -o etime=` (1 s resolution). Undefined when unknown.
 */
export function processStartedAt(pid: number, now: number): number | undefined {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	return process.platform === "linux" ? procStartedAt(pid, now) : psStartedAt(pid, now);
}

/** Linux clock ticks per second (`getconf CLK_TCK`; 100 on every mainstream kernel). */
const CLK_TCK = 100;

function procStartedAt(pid: number, now: number): number | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// fields after the `(comm)`, which may itself hold spaces or parens: field 22 is the start time in ticks
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		const ticks = Number(fields[19]);
		const uptime = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
		if (!Number.isFinite(ticks) || !Number.isFinite(uptime)) return undefined;
		return now - Math.round((uptime - ticks / CLK_TCK) * 1000);
	} catch {
		return undefined;
	}
}

function psStartedAt(pid: number, now: number): number | undefined {
	try {
		const proc = Bun.spawnSync(["ps", "-o", "etime=", "-p", String(pid)], { stderr: "ignore" });
		if (proc.exitCode !== 0) return undefined;
		const seconds = parseEtime(proc.stdout.toString());
		return seconds === undefined ? undefined : now - seconds * 1000;
	} catch {
		return undefined;
	}
}

/** `ps` elapsed time `[[dd-]hh:]mm:ss` → seconds. */
export function parseEtime(raw: string): number | undefined {
	const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(raw);
	if (!m) return undefined;
	const [, d, h, mm, ss] = m;
	return Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3_600 + Number(mm) * 60 + Number(ss);
}
