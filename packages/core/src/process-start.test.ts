import { describe, expect, test } from "bun:test";
import { parseEtime, processStartedAt } from "./process-start";

describe("parseEtime", () => {
	test("mm:ss, hh:mm:ss and dd-hh:mm:ss", () => {
		expect(parseEtime("  01:05\n")).toBe(65);
		expect(parseEtime("02:00:01")).toBe(7201);
		expect(parseEtime("3-00:00:00")).toBe(259_200);
	});

	test("anything else is unknown", () => {
		expect(parseEtime("")).toBeUndefined();
		expect(parseEtime("soon")).toBeUndefined();
	});
});

describe("processStartedAt", () => {
	test("this process started before now and not long ago", () => {
		const now = Date.now();
		const started = processStartedAt(process.pid, now);
		expect(started).toBeNumber();
		expect(started).toBeLessThanOrEqual(now + 1_000);
		expect(now - (started ?? 0)).toBeLessThan(10 * 60_000);
	});

	test("a pid that is not running, or not a pid, is unknown", () => {
		expect(processStartedAt(0, Date.now())).toBeUndefined();
		expect(processStartedAt(2 ** 30, Date.now())).toBeUndefined();
	});
});
