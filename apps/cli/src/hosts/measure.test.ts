import { describe, expect, test } from "bun:test";
import type { CpuInfo } from "node:os";
import type { Exec } from "@delacour/warden-core/exec";
import {
	clampPct,
	cpuUsedPct,
	createCpuSampler,
	createMeasurer,
	parseVmStat,
	readMemUsedPct,
	rollingAverage,
} from "./measure";
import { STAT_INTERVAL_MS } from "./relay-protocol";

/** `vm_stat` on an Apple silicon Mac (16 KiB pages), captured as is. */
const VM_STAT_ARM = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    11098.
Pages active:                                1028111.
Pages inactive:                              1024310.
Pages speculative:                              3023.
Pages throttled:                                   0.
Pages wired down:                             372291.
Pages purgeable:                               36974.
"Translation faults":                    28968618268.
Pages copy-on-write:                      1079082851.
Pages zero filled:                       17645939200.
Pages reactivated:                        2519125614.
Pages purged:                              235160357.
File-backed pages:                            532159.
Anonymous pages:                             1523285.
Pages stored in compressor:                  2454414.
Pages occupied by compressor:                 648792.
Decompressions:                           2121070373.
Compressions:                             2538492329.
Pageins:                                   368995532.
Pageouts:                                    3354970.
Swapins:                                    40016687.
Swapouts:                                   52647423.
`;
const ARM_TOTAL = 64 * 1024 ** 3;
/** (1028111 + 372291 + 648792) × 16384 ÷ 64 GiB */
const ARM_PCT = ((1028111 + 372291 + 648792) * 16384 * 100) / ARM_TOTAL;

/** `vm_stat` on an Intel Mac (4 KiB pages). */
const VM_STAT_INTEL = `Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages free:                               42531.
Pages active:                            1203392.
Pages inactive:                          1150012.
Pages speculative:                         10431.
Pages throttled:                               0.
Pages wired down:                         601234.
Pages purgeable:                           20114.
"Translation faults":                  912345678.
Pages copy-on-write:                    41234567.
Pages zero filled:                     512345678.
Pages reactivated:                      12345678.
Pages purged:                            1234567.
File-backed pages:                        801234.
Anonymous pages:                         1562601.
Pages stored in compressor:              1834567.
Pages occupied by compressor:             520113.
Decompressions:                         23456789.
Compressions:                           34567890.
Pageins:                                12345678.
Pageouts:                                 123456.
Swapins:                                  234567.
Swapouts:                                 345678.
`;
const INTEL_TOTAL = 16 * 1024 ** 3;
const INTEL_PCT = ((1203392 + 601234 + 520113) * 4096 * 100) / INTEL_TOTAL;

describe("parseVmStat", () => {
	test("Apple silicon: page size from the header, (active + wired + compressed) ÷ total", () => {
		expect(parseVmStat(VM_STAT_ARM, ARM_TOTAL)).toBeCloseTo(ARM_PCT, 6);
	});

	test("Intel: 4096-byte pages", () => {
		expect(parseVmStat(VM_STAT_INTEL, INTEL_TOTAL)).toBeCloseTo(INTEL_PCT, 6);
	});

	test("the page size is read, never assumed: the same counts with 4096 read 4× less", () => {
		const as4k = VM_STAT_ARM.replace("16384", "4096");
		expect(parseVmStat(as4k, ARM_TOTAL)).toBeCloseTo(ARM_PCT / 4, 6);
	});

	test("over 100 is clamped", () => {
		expect(parseVmStat(VM_STAT_ARM, 1024 ** 3)).toBe(100);
	});

	test("garbage, a missing header or line, or a bad total → null", () => {
		expect(parseVmStat("", ARM_TOTAL)).toBeNull();
		expect(parseVmStat("command not found", ARM_TOTAL)).toBeNull();
		expect(parseVmStat(VM_STAT_ARM.split("\n").slice(1).join("\n"), ARM_TOTAL)).toBeNull();
		expect(parseVmStat(VM_STAT_ARM.replace("page size of 16384", "page size of 0"), ARM_TOTAL)).toBeNull();
		expect(parseVmStat(VM_STAT_ARM.replace(/^Pages wired down:.*$/m, ""), ARM_TOTAL)).toBeNull();
		expect(parseVmStat(VM_STAT_ARM.replace(/^Pages occupied by compressor:.*$/m, ""), ARM_TOTAL)).toBeNull();
		expect(parseVmStat(VM_STAT_ARM.replace("1028111.", "lots."), ARM_TOTAL)).toBeNull();
		expect(parseVmStat(VM_STAT_ARM, 0)).toBeNull();
		expect(parseVmStat(VM_STAT_ARM, Number.NaN)).toBeNull();
	});
});

describe("readMemUsedPct", () => {
	const exec =
		(stdout: string, exitCode = 0, calls: string[][] = []): Exec =>
		async (cmd) => {
			calls.push([...cmd]);
			return { exitCode, stdout, stderr: "" };
		};

	test("runs vm_stat on darwin", async () => {
		const calls: string[][] = [];
		expect(
			await readMemUsedPct({ exec: exec(VM_STAT_ARM, 0, calls), platform: "darwin", totalMem: ARM_TOTAL })
		).toBeCloseTo(ARM_PCT, 6);
		expect(calls).toEqual([["vm_stat"]]);
	});

	test("Linux: what MemAvailable leaves of MemTotal, from /proc/meminfo", async () => {
		const calls: string[][] = [];
		const meminfo = "MemTotal:       16000000 kB\nMemFree:         1000000 kB\nMemAvailable:   12000000 kB\n";
		const read = (stdout: string) =>
			readMemUsedPct({ exec: exec(stdout, 0, calls), platform: "linux", totalMem: ARM_TOTAL });
		expect(await read(meminfo)).toBe(25);
		expect(calls).toEqual([["cat", "/proc/meminfo"]]);
		expect(await read("MemTotal: 16000000 kB\n")).toBeNull();
		expect(await read("")).toBeNull();
	});

	test("an OS with no reading, a failed run or a throwing exec → null, and nothing runs there", async () => {
		const calls: string[][] = [];
		expect(
			await readMemUsedPct({ exec: exec(VM_STAT_ARM, 0, calls), platform: "win32", totalMem: ARM_TOTAL })
		).toBeNull();
		expect(calls).toEqual([]);
		expect(await readMemUsedPct({ exec: exec(VM_STAT_ARM, 1), platform: "darwin", totalMem: ARM_TOTAL })).toBeNull();
		const throwing: Exec = async () => {
			throw new Error("spawn failed");
		};
		expect(await readMemUsedPct({ exec: throwing, platform: "darwin", totalMem: ARM_TOTAL })).toBeNull();
	});
});

const cpu = (user: number, sys: number, idle: number, nice = 0, irq = 0): CpuInfo => ({
	model: "test",
	speed: 0,
	times: { user, nice, sys, idle, irq },
});

describe("cpuUsedPct", () => {
	test("busy share of the time that passed, over every core", () => {
		const before = [cpu(100, 50, 850), cpu(0, 0, 1000)];
		const after = [cpu(400, 150, 1450), cpu(100, 0, 1900)];
		// busy Δ = 300 + 100 + 100 = 500; total Δ = 1000 + 1000 = 2000
		expect(cpuUsedPct(before, after)).toBeCloseTo(25, 9);
	});

	test("a zero-delta interval has no reading (null, never NaN)", () => {
		const same = [cpu(1, 2, 3)];
		expect(cpuUsedPct(same, same)).toBeNull();
	});

	test("counters that went backwards, or a core count that changed → null", () => {
		expect(cpuUsedPct([cpu(500, 0, 500)], [cpu(100, 0, 100)])).toBeNull();
		expect(cpuUsedPct([cpu(0, 0, 0)], [cpu(1, 0, 1), cpu(1, 0, 1)])).toBeNull();
		expect(cpuUsedPct([], [])).toBeNull();
	});

	test("all busy is 100, all idle is 0", () => {
		expect(cpuUsedPct([cpu(0, 0, 0)], [cpu(10, 0, 0)])).toBe(100);
		expect(cpuUsedPct([cpu(0, 0, 0)], [cpu(0, 0, 10)])).toBe(0);
	});
});

describe("createCpuSampler", () => {
	test("null on the first call, then the delta since the previous call", () => {
		const readings = [[cpu(0, 0, 0)], [cpu(50, 0, 50)], [cpu(50, 0, 150)]];
		let i = 0;
		const sampler = createCpuSampler({ cpus: () => readings[i++] ?? [], platform: "darwin" });
		expect(sampler()).toBeNull();
		expect(sampler()).toBe(50);
		expect(sampler()).toBe(0);
	});

	test("readings whose times are read lazily (Bun's os.cpus) are copied at sample time", () => {
		const clock = { busy: 0, idle: 0 };
		const lazy = (): CpuInfo[] => [
			{
				model: "lazy",
				speed: 0,
				get times() {
					return { user: clock.busy, nice: 0, sys: 0, idle: clock.idle, irq: 0 };
				},
			},
		];
		const sampler = createCpuSampler({ cpus: lazy, platform: "darwin" });
		expect(sampler()).toBeNull();
		clock.busy += 30;
		clock.idle += 70;
		expect(sampler()).toBe(30);
	});

	test("on an OS with no reading it never reads", () => {
		let reads = 0;
		const sampler = createCpuSampler({
			cpus: () => {
				reads++;
				return [cpu(0, 0, 0)];
			},
			platform: "win32",
		});
		expect(sampler()).toBeNull();
		expect(sampler()).toBeNull();
		expect(reads).toBe(0);
	});
});

describe("rollingAverage", () => {
	test("mean of the readings among the last 3 samples; null until the first reading; a null is not counted as 0", () => {
		const avg = rollingAverage(3);
		expect(avg.push(null)).toBeNull();
		expect(avg.push(30)).toBe(30);
		expect(avg.push(60)).toBe(45);
		expect(avg.push(null)).toBe(45);
		expect(avg.push(90)).toBe(75);
		expect(avg.push(0)).toBe(45);
		expect(avg.value()).toBe(45);
	});

	test("a null sample ages out the oldest reading; 3 nulls in a row bring the average back to null", () => {
		const avg = rollingAverage(3);
		avg.push(30);
		avg.push(60);
		avg.push(90);
		expect(avg.push(null)).toBe(75);
		expect(avg.push(null)).toBe(90);
		expect(avg.push(null)).toBeNull();
		expect(avg.value()).toBeNull();
		expect(avg.push(40)).toBe(40);
	});
});

describe("clampPct", () => {
	test("0–100, null for null or not finite", () => {
		expect(clampPct(-5)).toBe(0);
		expect(clampPct(105)).toBe(100);
		expect(clampPct(42.5)).toBe(42.5);
		expect(clampPct(null)).toBeNull();
		expect(clampPct(Number.NaN)).toBeNull();
		expect(clampPct(Number.POSITIVE_INFINITY)).toBeNull();
	});
});

describe("createMeasurer", () => {
	test("each beat: the latest reading and the 3-sample average of each", async () => {
		const cpuReadings = [[cpu(0, 0, 0)], [cpu(20, 0, 80)], [cpu(80, 0, 120)]];
		let i = 0;
		const measurer = createMeasurer({
			exec: async () => ({ exitCode: 0, stdout: VM_STAT_INTEL, stderr: "" }),
			platform: "darwin",
			totalMem: INTEL_TOTAL,
			cpus: () => cpuReadings[i++] ?? [],
			now: () => i * STAT_INTERVAL_MS,
		});
		const first = await measurer.sample();
		expect(first.latest.cpuUsedPct).toBeNull();
		expect(first.latest.memUsedPct).toBeCloseTo(INTEL_PCT, 6);
		expect(first.average.cpuUsedPct).toBeNull();
		const second = await measurer.sample();
		expect(second.latest.cpuUsedPct).toBe(20);
		const third = await measurer.sample();
		expect(third.latest.cpuUsedPct).toBe(60);
		expect(third.average.cpuUsedPct).toBe(40);
		expect(third.average.memUsedPct).toBeCloseTo(INTEL_PCT, 6);
	});

	test("a reading asked for between beats has fresh RAM, and leaves the CPU span and the average alone", async () => {
		const cpuReadings = [[cpu(0, 0, 0)], [cpu(20, 0, 80)], [cpu(80, 0, 120)]];
		let i = 0;
		let now = 0;
		let stdout = VM_STAT_INTEL;
		const measurer = createMeasurer({
			exec: async () => ({ exitCode: 0, stdout, stderr: "" }),
			platform: "darwin",
			totalMem: INTEL_TOTAL,
			cpus: () => cpuReadings[i++] ?? [],
			now: () => now,
		});
		await measurer.sample();
		now += STAT_INTERVAL_MS;
		const beat = await measurer.sample();
		stdout = VM_STAT_INTEL.replace("1203392", "0");
		for (let asked = 0; asked < 5; asked++) {
			now += 1_000;
			const extra = await measurer.sample();
			expect(extra.latest.memUsedPct).toBeLessThan(INTEL_PCT);
			expect(extra.latest.cpuUsedPct).toBe(20);
			expect(extra.average).toEqual(beat.average);
		}
		now += STAT_INTERVAL_MS;
		expect((await measurer.sample()).latest.cpuUsedPct).toBe(60);
	});
});
