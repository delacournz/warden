import { readFileSync } from "node:fs";
import type { CpuInfo } from "node:os";
import type { Exec } from "@delacour/warden-core/exec";

/**
 * What this runner measures in use, for the uplink `stat` (`measured.*`) and the policy's ceilings. macOS: RAM from
 * `vm_stat`, CPU from `os.cpus()` time deltas between two beats. Linux: RAM from `/proc/meminfo`, CPU from
 * `/proc/stat` deltas, with `/proc/loadavg` standing in while there is no delta (the first beat). Any other OS, and
 * any reading that cannot be parsed, is null ("no reading"), never a guess. Side effects are injected.
 */

/** A share 0–100, or null when there is no usable value (null, NaN, ±Infinity). */
export function clampPct(value: number | null): number | null {
	if (value === null || !Number.isFinite(value)) return null;
	return Math.min(100, Math.max(0, value));
}

const PAGE_SIZE = /page size of (\d+) bytes/;

/** `Pages <label>: <n>.` as a number, or undefined when the line is missing or not a count. */
function pages(text: string, label: string): number | undefined {
	const line = text.split("\n").find((l) => l.startsWith(`${label}:`));
	const raw = line
		?.slice(label.length + 1)
		.trim()
		.replace(/\.$/, "");
	if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
	return Number(raw);
}

/**
 * RAM in use, % of `totalMem` bytes, from `vm_stat` output: (active + wired + occupied by compressor) pages ×
 * the page size its header names (16384 on Apple silicon, 4096 on Intel; never assumed). `vm_stat` prints no
 * total, so `totalMem` is the host's (`hw.memsize`). Null when anything is missing or malformed.
 */
export function parseVmStat(text: string, totalMem: number): number | null {
	if (!Number.isFinite(totalMem) || totalMem <= 0) return null;
	const pageSize = Number(text.match(PAGE_SIZE)?.[1]);
	if (!Number.isInteger(pageSize) || pageSize <= 0) return null;
	const active = pages(text, "Pages active");
	const wired = pages(text, "Pages wired down");
	const compressed = pages(text, "Pages occupied by compressor");
	if (active === undefined || wired === undefined || compressed === undefined) return null;
	return clampPct(((active + wired + compressed) * pageSize * 100) / totalMem);
}

/** `<label>: <n> kB` from `/proc/meminfo`, or undefined when the line is missing. */
function kilobytes(text: string, label: string): number | undefined {
	const raw = new RegExp(`^${label}:\\s+(\\d+) kB$`, "m").exec(text)?.[1];
	return raw === undefined ? undefined : Number(raw);
}

/** What a kernel older than 3.14 has instead of `MemAvailable`: free memory plus the cache it can drop. */
function estimatedAvailable(text: string): number | undefined {
	const free = kilobytes(text, "MemFree");
	const buffers = kilobytes(text, "Buffers");
	const cached = kilobytes(text, "Cached");
	if (free === undefined || buffers === undefined || cached === undefined) return undefined;
	return free + buffers + cached + (kilobytes(text, "SReclaimable") ?? 0) - (kilobytes(text, "Shmem") ?? 0);
}

/** RAM in use, % of `MemTotal`, from `/proc/meminfo`: what `MemAvailable` leaves. Null when it cannot be read. */
export function parseMemInfo(text: string): number | null {
	const total = kilobytes(text, "MemTotal");
	const available = kilobytes(text, "MemAvailable") ?? estimatedAvailable(text);
	if (total === undefined || total <= 0 || available === undefined) return null;
	return clampPct(((total - available) * 100) / total);
}

/** Reads a `/proc` file; null when it cannot. */
export type ReadProcFile = (path: string) => string | null;

const readProc: ReadProcFile = (path) => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
};

export type MemDeps = { exec: Exec; platform: NodeJS.Platform; totalMem: number; readFile?: ReadProcFile };

/**
 * RAM in use now: `vm_stat` on macOS, `/proc/meminfo` on Linux. Null on another OS, on a failed or throwing run, or
 * on output it cannot read.
 */
export async function readMemUsedPct({ exec, platform, totalMem, readFile }: MemDeps): Promise<number | null> {
	if (platform === "linux") return parseMemInfo((readFile ?? readProc)("/proc/meminfo") ?? "");
	if (platform !== "darwin") return null;
	try {
		const result = await exec(["vm_stat"]);
		return result.exitCode === 0 ? parseVmStat(result.stdout, totalMem) : null;
	} catch {
		return null;
	}
}

/** Busy and total CPU time summed over every core, copied out of an `os.cpus()` reading. */
export type CpuTicks = { cores: number; busy: number; total: number };

/**
 * Copy the numbers now. Bun's `os.cpus()` fills `times` lazily, on first access: an array held until the next
 * beat and read then reports that beat's counters, so two held readings always look identical (zero delta).
 */
export function cpuTicks(cpus: readonly CpuInfo[]): CpuTicks {
	let busy = 0;
	let total = 0;
	for (const { times } of cpus) {
		const all = times.user + times.nice + times.sys + times.irq + times.idle;
		busy += all - times.idle;
		total += all;
	}
	return { cores: cpus.length, busy, total };
}

/**
 * CPU in use between two readings, % over every core. Null when no time passed (a zero delta), a counter went
 * backwards, or the core count changed: a reading there would be NaN or nonsense.
 */
export function cpuPctBetween(before: CpuTicks, after: CpuTicks): number | null {
	if (before.cores === 0 || before.cores !== after.cores) return null;
	const busy = after.busy - before.busy;
	const total = after.total - before.total;
	if (!(total > 0) || busy < 0) return null;
	return clampPct((busy * 100) / total);
}

/** `cpuPctBetween` over two `os.cpus()` readings. */
export function cpuUsedPct(before: readonly CpuInfo[], after: readonly CpuInfo[]): number | null {
	return cpuPctBetween(cpuTicks(before), cpuTicks(after));
}

/**
 * The `cpu` line of `/proc/stat` over every `cpuN` core. Idle is `idle + iowait`. Only the first eight fields count:
 * `guest` and `guest_nice` are already inside `user` and `nice`, and an emulator is mostly guest time.
 */
export function parseProcStat(text: string): CpuTicks | null {
	const lines = text.split("\n");
	const cores = lines.filter((l) => /^cpu\d+ /.test(l)).length;
	const all = lines.find((l) => l.startsWith("cpu "));
	const fields = all?.trim().split(/\s+/).slice(1, 9).map(Number) ?? [];
	if (cores === 0 || fields.length < 4 || !fields.every(Number.isFinite)) return null;
	const total = fields.reduce((sum, n) => sum + n, 0);
	const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
	return { cores, busy: total - idle, total };
}

/** The 1 minute load average of `/proc/loadavg` as a share of `cores`, %. */
export function parseLoadAvg(text: string, cores: number): number | null {
	const load = /^(\d+(?:\.\d+)?) /.exec(text)?.[1];
	if (load === undefined || cores <= 0) return null;
	return clampPct((Number(load) * 100) / cores);
}

export type CpuDeps = { cpus: () => readonly CpuInfo[]; platform: NodeJS.Platform; readFile?: ReadProcFile };

/** A sampler: each call returns the CPU % since the previous call; the first call (no previous) is null. */
export function createCpuSampler({ cpus, platform, readFile }: CpuDeps): () => number | null {
	if (platform === "linux") return createProcCpuSampler(cpus, readFile ?? readProc);
	let previous: CpuTicks | undefined;
	return () => {
		if (platform !== "darwin") return null;
		const now = cpuTicks(cpus());
		const pct = previous === undefined ? null : cpuPctBetween(previous, now);
		previous = now;
		return pct;
	};
}

function createProcCpuSampler(cpus: CpuDeps["cpus"], readFile: ReadProcFile): () => number | null {
	let previous: CpuTicks | null = null;
	return () => {
		const now = parseProcStat(readFile("/proc/stat") ?? "");
		const pct = previous === null || now === null ? null : cpuPctBetween(previous, now);
		previous = now;
		return pct ?? parseLoadAvg(readFile("/proc/loadavg") ?? "", now?.cores ?? cpus().length);
	};
}

/** How many beats the policy averages a measured ceiling over. */
export const MEASURE_WINDOW = 3;

export type RollingAverage = { push(sample: number | null): number | null; value(): number | null };

/**
 * Mean of the readings among the last `size` samples. A null sample (no reading) takes a slot in the window but is
 * not counted as 0, so one failed `vm_stat` neither lifts nor drops the average, yet it still ages out the oldest
 * reading: `size` nulls in a row bring the value back to null instead of holding a stale figure. Null until the
 * first reading.
 */
export function rollingAverage(size: number = MEASURE_WINDOW): RollingAverage {
	const window: (number | null)[] = [];
	const value = (): number | null => {
		const readings = window.filter((n): n is number => n !== null);
		return readings.length === 0 ? null : readings.reduce((sum, n) => sum + n, 0) / readings.length;
	};
	return {
		push(sample) {
			window.push(clampPct(sample));
			if (window.length > size) window.shift();
			return value();
		},
		value,
	};
}

export type Measured = { memUsedPct: number | null; cpuUsedPct: number | null };

/** `latest` = this beat's reading (what `stat.measured` carries); `average` = the `MEASURE_WINDOW` mean (what the policy gates on). */
export type MeasureSample = { latest: Measured; average: Measured };

export type MeasurerDeps = MemDeps & CpuDeps;

/** One measurer per uplink: call `sample()` once per stat beat. */
export function createMeasurer(deps: MeasurerDeps): { sample(): Promise<MeasureSample> } {
	const cpu = createCpuSampler(deps);
	const memAvg = rollingAverage();
	const cpuAvg = rollingAverage();
	return {
		async sample() {
			const latest: Measured = { memUsedPct: await readMemUsedPct(deps), cpuUsedPct: cpu() };
			return {
				latest,
				average: { memUsedPct: memAvg.push(latest.memUsedPct), cpuUsedPct: cpuAvg.push(latest.cpuUsedPct) },
			};
		},
	};
}
