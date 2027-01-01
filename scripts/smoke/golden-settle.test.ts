import { describe, expect, test } from "bun:test";
import { mean, parseArgs, refusal, type SettleResult, table } from "./golden-settle";

const result: SettleResult = {
	capSeconds: 90,
	buildSeconds: 201,
	settled: false,
	clones: [
		{ bootSeconds: 20, launchSeconds: 2, cpu: [100, 50] },
		{ bootSeconds: 30, launchSeconds: 4, cpu: [200, 50] },
	],
};

describe("golden-settle", () => {
	test("args: cap and clones are whole numbers, the profile a plain slug", () => {
		expect(parseArgs(["--cap", "0", "--clones", "2", "--profile", "iphone-17-pro"])).toEqual({
			success: true,
			data: { capSeconds: 0, clones: 2, profile: "iphone-17-pro", out: undefined },
		});
		for (const argv of [[], ["--cap", "-1"], ["--cap", "1.5"], ["--cap", "9", "--profile", "a b"], ["--nope", "1"]]) {
			expect(parseArgs(argv).success).toBe(false);
		}
	});

	test("never replaces a golden it did not build, and boots unleased clones only on CI", () => {
		expect(refusal({ existing: true, clones: 0, ci: true })).toContain("already");
		expect(refusal({ existing: false, clones: 1, ci: false })).toContain("CI");
		expect(refusal({ existing: false, clones: 0, ci: false })).toBeUndefined();
		expect(refusal({ existing: false, clones: 2, ci: true })).toBeUndefined();
	});

	test("one table row per run, clone figures averaged", () => {
		expect(mean([])).toBeUndefined();
		expect(table(result)).toContain("| 90 | 201 | no | 25 | 3 | 100 |");
		expect(table({ ...result, settled: true, clones: [] })).toContain("| 90 | 201 | yes | - | - | - |");
	});
});
