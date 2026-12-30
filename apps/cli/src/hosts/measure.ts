import type { CpuInfo } from "node:os";
import type { Exec } from "@delacour/warden-core/exec";

/**
 * What this machine measures in use, for the uplink `stat` (`measured.*`) and the policy's ceilings: RAM from
 * `vm_stat` (a Mac) or `/proc/meminfo` (Linux), CPU from `os.cpus()` time deltas between two beats. Any other OS, and any reading
 * that cannot be parsed, is null ("no reading"), never a guess. Side effects are injected.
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

/** RAM in use, % of `MemTotal`, from `/proc/meminfo`: what no new program could have (`MemAvailable`), page cache left out. */
export function parseMeminfo(text: string): number | null {
	const kb = (name: string) => Number(new RegExp(`^${name}:\\s*(\\d+) kB$`, "m").exec(text)?.[1] ?? Number.NaN);
	const total = kb("MemTotal");
	const available = kb("MemAvailable");
	return total > 0 ? clampPct(((total - available) * 100) / total) : null;
}

/** The OSes with a reading. */
const measures = (platform: NodeJS.Platform): boolean => platform === "darwin" || platform === "linux";

export type MemDeps = { exec: Exec; platform: NodeJS.Platform; totalMem: number };

/** Read and parse the RAM in use; null on an OS with no reading, on a failed or throwing run, or on output it cannot read. */
export async function readMemUsedPct({ exec, platform, totalMem }: MemDeps): Promise<number | null> {
	if (!measures(platform)) return null;
	try {
		const result = await exec(platform === "linux" ? ["cat", "/proc/meminfo"] : ["vm_stat"]);
		if (result.exitCode !== 0) return null;
		return platform === "linux" ? parseMeminfo(result.stdout) : parseVmStat(result.stdout, totalMem);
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

export type CpuDeps = { cpus: () => readonly CpuInfo[]; platform: NodeJS.Platform };

/** A sampler: each call returns the CPU % since the previous call; the first call (no previous) is null. */
export function createCpuSampler({ cpus, platform }: CpuDeps): () => number | null {
	let previous: CpuTicks | undefined;
	return () => {
		if (!measures(platform)) return null;
		const now = cpuTicks(cpus());
		const pct = previous === undefined ? null : cpuPctBetween(previous, now);
		previous = now;
		return pct;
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

export type MeasurerDeps = MemDeps & CpuDeps & { now: () => number };

/**
 * The least time between two readings that count towards the average, under the shortest beat. The dashboard can ask
 * for a reading at any moment, and each one taking a slot would shrink the average the ceilings gate on to seconds.
 */
export const MEASURE_MIN_GAP_MS = 10_000;

/**
 * One measurer per uplink: call `sample()` once per stat beat, and whenever the relay asks. One that comes sooner than
 * {@link MEASURE_MIN_GAP_MS} reads RAM afresh and repeats the rest: CPU over a moment is noise.
 */
export function createMeasurer(deps: MeasurerDeps): { sample(): Promise<MeasureSample> } {
	const cpu = createCpuSampler(deps);
	const memAvg = rollingAverage();
	const cpuAvg = rollingAverage();
	let counted: { at: number; sample: MeasureSample } | undefined;
	return {
		async sample() {
			const memUsedPct = await readMemUsedPct(deps);
			const at = deps.now();
			const since = counted === undefined ? undefined : at - counted.at;
			// a clock set back counts as a beat, or nothing would until it caught up
			if (counted !== undefined && since !== undefined && since >= 0 && since < MEASURE_MIN_GAP_MS) {
				const { latest, average } = counted.sample;
				return { latest: { memUsedPct, cpuUsedPct: latest.cpuUsedPct }, average };
			}
			const latest: Measured = { memUsedPct, cpuUsedPct: cpu() };
			const average = { memUsedPct: memAvg.push(latest.memUsedPct), cpuUsedPct: cpuAvg.push(latest.cpuUsedPct) };
			counted = { at, sample: { latest, average } };
			return counted.sample;
		},
	};
}
